// SPDX-License-Identifier: GPL-3.0-or-later
// A recipe in Finder's right-click menu: a Quick Action, the bundle macOS
// reads from ~/Library/Services, made of two files written here. It names
// only the recipe's id: choosing it opens the recipe's own link, and
// Offlane runs the recipe on what is selected in Finder, as its hotkey
// would. Its name in the menu is the recipe's, held only where the menu
// reads it.
//
// The files are the same, byte for byte, for the same recipe and name, so
// a bundle can be told to be Offlane's before anything in it is removed:
// one the person made, or changed, is never touched.
//
// Pure: no Electron, Node or React import.
import { recipeItemId } from './launcher';
import { isRecipeId } from './types';

/** How a Quick Action's folder ends. */
export const QUICK_ACTION_EXTENSION = '.workflow';

/** The key, in a Quick Action's Info.plist, naming the recipe it runs: what
 *  marks a bundle as Offlane's. */
export const QUICK_ACTION_KEY = 'OfflaneRecipe';

/** The files a Quick Action is made of, by path inside its folder. */
export const QUICK_ACTION_FILES = [
  'Contents/Info.plist',
  'Contents/document.wflow',
] as const;

/** The longest name a Quick Action's folder is given, in characters. */
const MAX_NAME = 80;

/** A folder's name from a recipe's: nothing a disk or Finder refuses, and
 *  nothing hidden. "Name (2)" and on, for the `tries`th name tried. */
export function quickActionFolder(name: string, tries = 1): string {
  const plain =
    name
      .replace(/[/:\p{Cc}]/gu, '-')
      .replace(/^[.\s]+/, '')
      .trim()
      .slice(0, MAX_NAME)
      .trim() || 'Recipe';
  return `${tries > 1 ? `${plain} (${tries})` : plain}${QUICK_ACTION_EXTENSION}`;
}

/** Text as a property list holds it. */
const xml = (text: string) =>
  text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');

/** The same text read back. */
const unxml = (text: string) =>
  text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');

/** A menu name as it is shown: one line, without what can't be seen. */
const menuName = (name: string) =>
  name.replace(/\p{Cc}+/gu, ' ').trim() || 'Recipe';

const HEAD = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
`;

/** The Info.plist: what Finder lists, under the recipe's name, for any
 *  file or folder selected there. */
export function quickActionInfo(id: string, name: string): string {
  if (!isRecipeId(id)) throw new Error('Not a recipe');
  return `${HEAD}<dict>
	<key>NSServices</key>
	<array>
		<dict>
			<key>NSMenuItem</key>
			<dict>
				<key>default</key>
				<string>${xml(menuName(name))}</string>
			</dict>
			<key>NSMessage</key>
			<string>runWorkflowAsService</string>
			<key>NSRequiredContext</key>
			<dict>
				<key>NSApplicationIdentifier</key>
				<string>com.apple.finder</string>
			</dict>
			<key>NSSendFileTypes</key>
			<array>
				<string>public.item</string>
			</array>
		</dict>
	</array>
	<key>${QUICK_ACTION_KEY}</key>
	<string>${id}</string>
</dict>
</plist>
`;
}

/** An id written as a UUID, as Automator names each part of a workflow. */
const asUuid = (id: string, part: string) => {
  const hex = `${part}${id.slice(part.length)}`.toUpperCase();
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join('-');
};

/** The command the Quick Action runs: opens the recipe's link, and
 *  nothing else. The id is hex alone, so nothing in it is read by the
 *  shell. */
export const quickActionCommand = (id: string): string => {
  if (!isRecipeId(id)) throw new Error('Not a recipe');
  return `/usr/bin/open -g 'offlane://run/${recipeItemId(id)}'`;
};

/** The workflow: one Run Shell Script step that opens the recipe's link. */
export function quickActionWorkflow(id: string): string {
  const command = quickActionCommand(id);
  return `${HEAD}<dict>
	<key>AMApplicationBuild</key>
	<string>523</string>
	<key>AMApplicationVersion</key>
	<string>2.10</string>
	<key>AMDocumentVersion</key>
	<string>2</string>
	<key>actions</key>
	<array>
		<dict>
			<key>action</key>
			<dict>
				<key>AMAccepts</key>
				<dict>
					<key>Container</key>
					<string>List</string>
					<key>Optional</key>
					<true/>
					<key>Types</key>
					<array>
						<string>com.apple.cocoa.string</string>
					</array>
				</dict>
				<key>AMActionVersion</key>
				<string>2.0.3</string>
				<key>AMApplication</key>
				<array>
					<string>Automator</string>
				</array>
				<key>AMParameterProperties</key>
				<dict>
					<key>COMMAND_STRING</key>
					<dict/>
					<key>CheckedForUserDefaultShell</key>
					<dict/>
					<key>inputMethod</key>
					<dict/>
					<key>shell</key>
					<dict/>
					<key>source</key>
					<dict/>
				</dict>
				<key>AMProvides</key>
				<dict>
					<key>Container</key>
					<string>List</string>
					<key>Types</key>
					<array>
						<string>com.apple.cocoa.string</string>
					</array>
				</dict>
				<key>ActionBundlePath</key>
				<string>/System/Library/Automator/Run Shell Script.action</string>
				<key>ActionName</key>
				<string>Run Shell Script</string>
				<key>ActionParameters</key>
				<dict>
					<key>COMMAND_STRING</key>
					<string>${xml(command)}</string>
					<key>CheckedForUserDefaultShell</key>
					<true/>
					<key>inputMethod</key>
					<integer>1</integer>
					<key>shell</key>
					<string>/bin/sh</string>
					<key>source</key>
					<string></string>
				</dict>
				<key>BundleIdentifier</key>
				<string>com.apple.RunShellScript</string>
				<key>CFBundleVersion</key>
				<string>2.0.3</string>
				<key>CanShowSelectedItemsWhenRun</key>
				<false/>
				<key>CanShowWhenRun</key>
				<true/>
				<key>Category</key>
				<array>
					<string>AMCategoryUtilities</string>
				</array>
				<key>Class Name</key>
				<string>RunShellScriptAction</string>
				<key>InputUUID</key>
				<string>${asUuid(id, '1')}</string>
				<key>OutputUUID</key>
				<string>${asUuid(id, '2')}</string>
				<key>UUID</key>
				<string>${asUuid(id, '3')}</string>
				<key>isViewVisible</key>
				<integer>1</integer>
			</dict>
		</dict>
	</array>
	<key>connectors</key>
	<dict/>
	<key>workflowMetaData</key>
	<dict>
		<key>applicationBundleID</key>
		<string>com.apple.finder</string>
		<key>serviceInputTypeIdentifier</key>
		<string>com.apple.Automator.fileSystemObject</string>
		<key>serviceOutputTypeIdentifier</key>
		<string>com.apple.Automator.nothing</string>
		<key>serviceProcessesInput</key>
		<integer>0</integer>
		<key>workflowTypeIdentifier</key>
		<string>com.apple.Automator.servicesMenu</string>
	</dict>
</dict>
</plist>
`;
}

/** A Quick Action's files, by path inside its folder. */
export const quickActionFiles = (
  id: string,
  name: string,
): Record<(typeof QUICK_ACTION_FILES)[number], string> => ({
  'Contents/Info.plist': quickActionInfo(id, name),
  'Contents/document.wflow': quickActionWorkflow(id),
});

/** The largest Info.plist read, in bytes: Offlane's are far smaller. */
export const MAX_INFO_BYTES = 16 * 1024;

/**
 * Whose a Quick Action is, from its two files: the recipe it runs and the
 * name it shows, if both are exactly as Offlane writes them for that
 * recipe and name; null for anything else, which is never Offlane's to
 * change.
 */
export function readQuickAction(
  info: string,
  workflow: string,
): { id: string; name: string } | null {
  const id = new RegExp(
    `<key>${QUICK_ACTION_KEY}</key>\\s*<string>([0-9a-f]{32})</string>`,
  ).exec(info)?.[1];
  const shown = /<key>default<\/key>\s*<string>([^<]*)<\/string>/.exec(
    info,
  )?.[1];
  if (!id || shown === undefined) return null;
  const name = unxml(shown);
  return quickActionInfo(id, name) === info &&
    quickActionWorkflow(id) === workflow
    ? { id, name }
    : null;
}
