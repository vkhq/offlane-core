// SPDX-License-Identifier: GPL-3.0-or-later
// Save as Project: what is open now, as a list to untick before it is kept.
// The apps that run, the documents their windows show, the tabs of the
// browsers the person has allowed, and where the windows are. Only the
// rules: the core reads the Mac. A browser not allowed is never read, and
// is listed with a plain reason. No Electron, Node or React imports, so
// every face and the unit tests load it.
import { isBundleId } from '../launcher/clipboard';
import { isTrayPath, nameOf } from '../launcher/edgeTray';
import type { ShelvedBrowserWindow } from '../launcher/shelf';
import type { FormField, FormValues } from '../launcher/views';
import type { OpenWindow } from '../windows/saved';
import { opensAsProgram, projectUrl } from './read';
import {
  MAX_PROJECT_APPS,
  MAX_PROJECT_FILES,
  MAX_PROJECT_LINKS,
  MAX_PROJECT_WINDOWS,
} from './types';

export const SAVE_AS_PROJECT_COMMAND = {
  id: 'command:save-as-project',
  title: 'Save as Project',
  keywords: ['project', 'keep what is open', 'workspace', 'session', 'tabs'],
} as const;

/** A document open in an app, as its window says. */
export interface OpenDocument {
  bundleId: string;
  path: string;
}

/** A tab open in a browser that may be read. */
export interface OpenTab {
  bundleId: string;
  url: string;
  title: string;
}

/** Why a browser's tabs weren't read. */
export type Unread = 'not-allowed' | 'refused' | 'failed';

/** A browser whose tabs weren't read, with why. */
export interface UnreadBrowser {
  bundleId: string;
  name: string;
  why: Unread;
}

export const UNREAD_TEXT: Record<Unread, string> = {
  'not-allowed': 'Its tabs aren’t read until you allow it',
  refused:
    'macOS doesn’t let Offlane control it. Allow it in System Settings › Privacy & Security › Automation',
  failed: 'Its tabs couldn’t be read',
};

/** Everything that is open now, as Save as Project offers it. */
export interface OpenNow {
  apps: { bundleId: string; name: string; path: string }[];
  documents: OpenDocument[];
  tabs: OpenTab[];
  windows: OpenWindow[];
  unread: UnreadBrowser[];
  /** Whether windows and documents could be read (Accessibility). */
  windowsRead: boolean;
}

/** The documents the native part said each window shows: whole paths to
 *  files that open as documents, each once. Anything else is left out. */
export function readDocuments(listed: unknown): OpenDocument[] {
  if (!Array.isArray(listed)) return [];
  const found: OpenDocument[] = [];
  const seen = new Set<string>();
  for (const app of listed as unknown[]) {
    if (!app || typeof app !== 'object') continue;
    const { bundleId, windows } = app as Record<string, unknown>;
    if (!isBundleId(bundleId) || !Array.isArray(windows)) continue;
    for (const window of windows as unknown[]) {
      if (!window || typeof window !== 'object') continue;
      const { document } = window as Record<string, unknown>;
      if (!isTrayPath(document) || seen.has(document)) continue;
      if (opensAsProgram(document, false)) continue;
      seen.add(document);
      found.push({ bundleId, path: document });
      if (found.length >= MAX_PROJECT_FILES) return found;
    }
  }
  return found;
}

/** A browser's windows of tabs as one list, only web pages, each once. */
export function tabsOf(
  bundleId: string,
  windows: readonly ShelvedBrowserWindow[],
): OpenTab[] {
  const seen = new Set<string>();
  const tabs: OpenTab[] = [];
  for (const window of windows) {
    for (const tab of window.tabs) {
      const url = projectUrl(tab.url);
      if (!url || seen.has(url)) continue;
      seen.add(url);
      tabs.push({ bundleId, url, title: tab.title });
    }
  }
  return tabs;
}

const APP = 'app:';
const DOC = 'doc:';
const TAB = 'tab:';
const ALLOW = 'allow:';
const WINDOWS = 'windows';

/** The form's fields: a name, then each thing open, ticked, to untick.
 *  A browser that wasn't read says why; one not allowed yet can be. */
export function saveFields(open: OpenNow, name: string): FormField[] {
  const fields: FormField[] = [
    { id: 'name', kind: 'text', label: 'Name', value: name, required: true },
  ];
  const appName = new Map(open.apps.map((app) => [app.bundleId, app.name]));
  const first = (field: FormField, hint: string) => {
    field.hint = hint;
    return field;
  };
  open.apps.slice(0, MAX_PROJECT_APPS).forEach((app, at) => {
    const field: FormField = {
      id: `${APP}${app.bundleId}`,
      kind: 'checkbox',
      label: app.name,
      value: true,
    };
    fields.push(at === 0 ? first(field, 'Apps to open') : field);
  });
  open.documents.forEach((document, at) => {
    const field: FormField = {
      id: `${DOC}${at}`,
      kind: 'checkbox',
      label: `${nameOf(document.path)} (${appName.get(document.bundleId) ?? 'its app'})`,
      value: true,
    };
    fields.push(at === 0 ? first(field, 'Documents to open') : field);
  });
  open.tabs.slice(0, MAX_PROJECT_LINKS).forEach((tab, at) => {
    const field: FormField = {
      id: `${TAB}${at}`,
      kind: 'checkbox',
      label: tab.title || tab.url,
      value: true,
    };
    fields.push(at === 0 ? first(field, 'Tabs to open') : field);
  });
  if (open.windows.length > 0) {
    fields.push({
      id: WINDOWS,
      kind: 'checkbox',
      label: `Where the Windows Are (${Math.min(open.windows.length, MAX_PROJECT_WINDOWS)})`,
      value: true,
    });
  } else if (!open.windowsRead) {
    fields[0].hint =
      'Windows and documents aren’t listed without Accessibility. Allow it in Settings › Launcher.';
  }
  for (const browser of open.unread) {
    if (browser.why === 'not-allowed') {
      fields.push({
        id: `${ALLOW}${browser.bundleId}`,
        kind: 'checkbox',
        label: `Allow Reading Tabs in ${browser.name}`,
        value: false,
        hint: `${UNREAD_TEXT['not-allowed']}. Private windows are never read.`,
      });
    }
  }
  return fields;
}

/** What is left out with a plain reason, for the form's top. */
export function unreadLines(open: OpenNow): string[] {
  return open.unread
    .filter(({ why }) => why !== 'not-allowed')
    .map(({ name, why }) => `${name}: ${UNREAD_TEXT[why]}`);
}

/** The browsers the person ticked to allow, by bundle id. */
export const allowedNow = (values: FormValues, open: OpenNow): string[] =>
  open.unread
    .filter(
      ({ bundleId, why }) =>
        why === 'not-allowed' && values[`${ALLOW}${bundleId}`] === true,
    )
    .map(({ bundleId }) => bundleId);

/** The project to keep from what was left ticked, for the store to check
 *  as any other. Windows are kept only of apps kept. */
export function projectFromSave(
  values: FormValues,
  open: OpenNow,
  name: string,
): Record<string, unknown> {
  const apps = open.apps
    .slice(0, MAX_PROJECT_APPS)
    .filter(({ bundleId }) => values[`${APP}${bundleId}`] !== false);
  const kept = new Set(apps.map(({ bundleId }) => bundleId));
  return {
    name,
    apps,
    files: open.documents
      .filter((_, at) => values[`${DOC}${at}`] !== false)
      .map(({ bundleId, path }) => ({ path, app: bundleId })),
    links: open.tabs
      .slice(0, MAX_PROJECT_LINKS)
      .filter((_, at) => values[`${TAB}${at}`] !== false)
      .map(({ bundleId, url, title }) => ({ url, title, browser: bundleId })),
    windows:
      values[WINDOWS] === false
        ? []
        : open.windows
            .filter(({ bundleId }) => kept.has(bundleId))
            .slice(0, MAX_PROJECT_WINDOWS)
            .map(({ bundleId, title, frame }) => ({ bundleId, title, frame })),
  };
}
