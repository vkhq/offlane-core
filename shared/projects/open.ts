// SPDX-License-Identifier: GPL-3.0-or-later
// The rules of opening and closing a project: which of its apps need
// starting, which apps opening it started, what closing it may put away,
// and what is said afterwards. The core does the opening; this only
// decides. No Electron, Node or React imports, so every face and the unit
// tests load it.
import { namesLine } from '../launcher/shelf';
import type { Project, ProjectWindow } from './types';

/** Every app a project names: its own, those its files open in, its
 *  links' browsers and its windows' apps. */
export function appsOf(project: Project): Set<string> {
  return new Set([
    ...project.apps.map(({ bundleId }) => bundleId),
    ...project.files.flatMap(({ app }) => (app ? [app] : [])),
    ...project.links.flatMap(({ browser }) => (browser ? [browser] : [])),
    ...project.windows.map(({ bundleId }) => bundleId),
  ]);
}

/** The project's own apps that don't run yet, in its order: those that do
 *  are used as they are, never started twice. */
export const appsToStart = (
  project: Project,
  running: ReadonlySet<string>,
): Project['apps'] =>
  project.apps.filter(({ bundleId }) => !running.has(bundleId));

/**
 * The apps opening a project started: those of the project that run now
 * and didn't before. Only these are ever put away again by closing it; an
 * app that ran already, or one the project doesn't name, is left alone.
 */
export function startedApps(
  project: Project,
  before: ReadonlySet<string>,
  now: ReadonlySet<string>,
): string[] {
  return [...appsOf(project)].filter((id) => now.has(id) && !before.has(id));
}

/** The kept windows of a project, by app. */
export function windowsByApp(project: Project): Map<string, ProjectWindow[]> {
  const by = new Map<string, ProjectWindow[]>();
  for (const window of project.windows) {
    by.set(window.bundleId, [...(by.get(window.bundleId) ?? []), window]);
  }
  return by;
}

/** What opening came to. */
export interface OpenedSummary {
  name: string;
  /** Apps that couldn't be started, by name. */
  failed: readonly string[];
  /** Apps whose windows didn't come in time, by name. */
  slow: readonly string[];
  /** What was missing, in lines (missingLines). */
  missing: readonly string[];
  /** Whether it was closed before it had finished opening. */
  stopped: boolean;
}

/** What is said once a project has opened. */
export function openedLine({
  name,
  failed,
  slow,
  missing,
  stopped,
}: OpenedSummary): string {
  if (stopped) return `${name} was closed before it had finished opening`;
  const parts = [`${name} is open`];
  if (failed.length > 0) {
    parts.push(`${namesLine([...failed])} couldn’t be opened`);
  }
  if (slow.length > 0) {
    parts.push(
      `${namesLine([...slow])} didn’t show ${slow.length === 1 ? 'its' : 'their'} windows in time, so they weren’t put in place`,
    );
  }
  parts.push(...missing);
  return parts.join('. ');
}

/** What is said once a project has been put away. `still` are the apps
 *  asked to quit that still run: they may be asking to save. */
export function closedLine(
  name: string,
  asked: number,
  still: readonly string[],
): string {
  if (asked === 0) {
    return `${name} is closed. Nothing it opened needed putting away`;
  }
  if (still.length === 0) return `${name} is closed`;
  return `${name} is closed. ${namesLine([...still])} ${still.length === 1 ? 'is' : 'are'} still open, and may be asking to save`;
}
