// SPDX-License-Identifier: GPL-3.0-or-later
// Save as Project: reads what is open now (the apps that run, as Shelve
// Everything lists them, the documents their windows show, where the
// windows are, and the tabs of the browsers the person has allowed) and
// shows it as a list to untick before it is kept. A browser not allowed is
// never asked, and says so; a browser's private windows are never read, as
// the tab scripts pass them over (shelf.ts). Nothing is opened, closed or
// quit here. The script runner is passed in with no default, as asking a
// browser could start it. No Electron import.
import { readRunning } from '../../shared/launcher/idleCloser';
import {
  readTabs,
  shelfCandidates,
  tabScripts,
} from '../../shared/launcher/shelf';
import type { RunResult } from '../../shared/launcher/types';
import type { FormResult } from '../../shared/launcher/views';
import { projectNameProblem } from '../../shared/projects/read';
import {
  allowedNow,
  type OpenNow,
  type OpenTab,
  projectFromSave,
  readDocuments,
  SAVE_AS_PROJECT_COMMAND,
  saveFields,
  unreadLines,
  type UnreadBrowser,
} from '../../shared/projects/save';
import { readOpenWindows } from '../../shared/windows/saved';
import type { LauncherNative } from '../native/launcher';
import { runAppleScript, type RunScript } from '../launcher/applescript';
import type { Views } from '../launcher/views';
import type { ProjectStore } from './store';

/** As long as the person may take over macOS's question, the first time a
 *  browser is asked. */
const ASK_TIMEOUT_MS = 60_000;

/** Browsers whose tabs can't be read here, by how their bundle ids start:
 *  their windows are titled after the page shown too. */
const OTHER_BROWSERS =
  /^(?:org\.mozilla\.|org\.torproject\.|app\.zen-browser\.|com\.duckduckgo\.|com\.kagi\.|com\.operasoftware\.|com\.vivaldi\.|company\.thebrowser\.)/i;

const isBrowser = (bundleId: string) =>
  tabScripts(bundleId) !== null || OTHER_BROWSERS.test(bundleId);

export interface ProjectSaverDeps {
  native: () => Pick<
    LauncherNative,
    'runningApps' | 'regularApps' | 'appWindows'
  > | null;
  /** Whether Offlane has Accessibility, without asking. */
  trusted: () => boolean;
  store: Pick<ProjectStore, 'list' | 'save' | 'browsers' | 'allowBrowser'>;
  views: Pick<Views, 'pushForm'>;
  /** Runs an AppleScript; a test's own, so no browser is ever asked. */
  run: RunScript;
  /** An installed app's name, by bundle id. */
  nameOf: (bundleId: string) => string | null;
  /** Offlane's own: never saved in a project. */
  ownBundleId: string;
}

export class ProjectSaver {
  constructor(private readonly deps: ProjectSaverDeps) {}

  /** What is open now. Browsers not allowed are listed as unread, and are
   *  never asked. */
  async openNow(): Promise<OpenNow> {
    const native = this.deps.native();
    if (!native?.runningApps || !native.regularApps) {
      throw new Error('Projects can’t be saved on this Mac');
    }
    const regular = new Set(
      (native.regularApps() ?? [])
        .map(({ pid }) => pid)
        .filter((pid) => Number.isSafeInteger(pid)),
    );
    const own = this.deps.ownBundleId;
    const apps = shelfCandidates(
      readRunning(native.runningApps()),
      regular,
      own,
      this.deps.nameOf,
    ).map(({ bundleId, name, path }) => ({ bundleId, name, path }));
    const windowsRead = this.deps.trusted() && Boolean(native.appWindows);
    let listed: unknown = [];
    if (windowsRead) {
      try {
        listed = native.appWindows?.();
      } catch (error) {
        console.warn('[projects] The windows couldn’t be listed:', error);
      }
    }
    const skip = (bundleId: string) => bundleId === own;
    const allowed = new Set(await this.deps.store.browsers());
    const tabs: OpenTab[] = [];
    const unread: UnreadBrowser[] = [];
    for (const app of apps) {
      const scripts = tabScripts(app.bundleId);
      if (!scripts) continue;
      if (!allowed.has(app.bundleId)) {
        unread.push({
          bundleId: app.bundleId,
          name: app.name,
          why: 'not-allowed',
        });
        continue;
      }
      const result = await runAppleScript(
        scripts.read,
        ASK_TIMEOUT_MS,
        this.deps.run,
      );
      if (result.kind === 'ok') {
        for (const window of readTabs(result.output)) {
          for (const tab of window.tabs) {
            tabs.push({
              bundleId: app.bundleId,
              url: tab.url,
              title: tab.title,
            });
          }
        }
      } else {
        unread.push({
          bundleId: app.bundleId,
          name: app.name,
          why: result.kind === 'refused' ? 'refused' : 'failed',
        });
      }
    }
    const seen = new Set<string>();
    return {
      apps,
      documents: readDocuments(
        Array.isArray(listed)
          ? (listed as { bundleId?: unknown }[]).filter(
              (one) =>
                typeof one?.bundleId !== 'string' ||
                (!skip(one.bundleId) && !isBrowser(one.bundleId)),
            )
          : [],
      ),
      // Web pages only, each once.
      tabs: tabs.filter(({ url }) => {
        if (!/^https?:/i.test(url) || seen.has(url)) return false;
        seen.add(url);
        return true;
      }),
      // A browser's window is titled after the page it shows, and nothing
      // here says which are private: where each is is kept, never the title.
      windows: readOpenWindows(listed, skip).map((window) =>
        isBrowser(window.bundleId) ? { ...window, title: '' } : window,
      ),
      unread,
      windowsRead,
    };
  }

  /** Save as Project: the list of what is open, to untick, and a name. */
  async form(): Promise<RunResult> {
    const open = await this.openNow();
    const taken = (await this.deps.store.list()).map(({ name }) => name);
    const fields = saveFields(open, '');
    const left = unreadLines(open);
    if (left.length > 0) {
      fields[0].hint = [fields[0].hint, ...left].filter(Boolean).join('. ');
    }
    return this.deps.views.pushForm(
      {
        type: 'form',
        title: SAVE_AS_PROJECT_COMMAND.title,
        submit: 'Save Project',
        fields,
      },
      async (values): Promise<FormResult> => {
        const name = String(values.name ?? '').trim();
        const problem = projectNameProblem(name, taken);
        if (problem) return { kind: 'errors', errors: { name: problem } };
        const allow = allowedNow(values, open);
        for (const bundleId of allow) {
          await this.deps.store.allowBrowser(bundleId, true);
        }
        const saved = await this.deps.store.save(
          projectFromSave(values, open, name),
        );
        return {
          kind: 'done',
          hide: false,
          toast:
            allow.length > 0
              ? `${saved.name} saved. Run Save as Project again to add the tabs you allowed`
              : `${saved.name} saved`,
          pop: true,
        };
      },
    );
  }
}
