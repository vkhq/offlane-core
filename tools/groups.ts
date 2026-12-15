import type { ToolGroupInfo } from './manifest';

/**
 * The tool groups, in the order the app lists them. A tool's group is the
 * folder it sits in: `tools/<group id>/<tool id>/`. A group may be here
 * before it has a tool, so a tool can be made in it; it is listed only
 * once it has one (see `groupsWithTools`).
 */
export const groups: readonly ToolGroupInfo[] = [
  { id: 'video', name: 'Video', icon: 'Video' },
  { id: 'audio', name: 'Audio', icon: 'Music' },
  { id: 'images', name: 'Images', icon: 'Image' },
  { id: 'pdf', name: 'PDF', icon: 'FilePdf' },
  { id: 'documents', name: 'Documents', icon: 'FileText' },
  { id: 'text', name: 'Text', icon: 'TextSquare' },
  { id: 'files', name: 'Files', icon: 'Folder' },
];

/**
 * The groups that have at least one of `tools`, in their order: an empty
 * group would show as a heading with nothing under it in every list of
 * groups (the sidebar, Home, the launcher).
 */
export const groupsWithTools = (
  all: readonly ToolGroupInfo[],
  tools: readonly { group: string }[],
): ToolGroupInfo[] =>
  all.filter(({ id }) => tools.some(({ group }) => group === id));
