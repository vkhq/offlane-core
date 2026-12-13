// SPDX-License-Identifier: GPL-3.0-or-later
// Projects in the launcher: their rows, the open project's files and links
// as rows of their own, New Project and Close Project, the list of them
// all and the form that makes or changes one. Opening and closing are
// ProjectOpener's; the projects are ProjectStore's. A link that names a
// project never opens it by itself: it shows the project's row, for the
// person to open it with ↵, as anything may open a link. Nothing here shows
// a window. No Electron import, so unit tests load it.
import type { CheckedRun } from '../../../shared/launcher/commands';
import { Confirm } from '../../../shared/launcher/confirm';
import { type RankContext, rankScored } from '../../../shared/launcher/rank';
import type {
  LauncherItem,
  RunDone,
  RunResult,
  ScoredItem,
} from '../../../shared/launcher/types';
import type { FormResult, ViewSection } from '../../../shared/launcher/views';
import {
  NEW_PROJECT_COMMAND,
  PROJECTS_COMMAND,
  type ProjectMenuLine,
  projectFormFields,
  projectItem,
  projectPartItemId,
  projectPartItems,
  projectPartOf,
  readProjectForm,
} from '../../../shared/projects/launcher';
import {
  type Project,
  projectIdOfItem,
  projectItemId,
} from '../../../shared/projects/types';
import { recipeItemId } from '../../../shared/recipes/launcher';
import type { ProjectOpener } from '../../projects/opener';
import type { ProjectSaver } from '../../projects/saver';
import type { ProjectStore } from '../../projects/store';
import type { Views } from '../views';

/** The most project rows search lists at once. */
const MAX_PROJECT_ROWS = 8;

export interface ProjectRowsDeps {
  store: Pick<ProjectStore, 'list' | 'save' | 'remove'>;
  opener: Pick<
    ProjectOpener,
    'switchTo' | 'close' | 'currentId' | 'isOpen' | 'busy'
  >;
  views: Pick<Views, 'push' | 'pushForm' | 'patch'>;
  /** Opens one of the open project's files, or one of its links. */
  open: (target: { path: string; app?: string } | { url: string }) => void;
  /** The app to open a file in, by bundle id: where it is installed. */
  pathOf: (bundleId: string) => string | null;
  hidePanel: () => Promise<void>;
  /** A notification, for what ends after the panel has gone. */
  tell: (title: string, body: string) => void;
  /** The Work Session lists kept, by name. */
  workLists: () => string[];
  learnt: () => Omit<RankContext, 'now'>;
  /** Forgets what was kept of a deleted project's row: its alias, its
   *  hotkey and how often it was used. */
  forget: (itemId: string) => void;
  /** Save as Project's form; without it, it isn't offered. */
  saver?: Pick<ProjectSaver, 'form'>;
  pins: () => { pinned: readonly string[]; hidden: readonly string[] };
  now?: () => number;
}

const note = (toast: string): RunDone => ({ kind: 'done', hide: false, toast });

export class ProjectRows {
  private projects: Project[] = [];
  private readonly confirm: Confirm;
  /** The Projects list last shown, to leave out one deleted in it. */
  private listed: string | null = null;

  constructor(private readonly deps: ProjectRowsDeps) {
    this.confirm = new Confirm(deps.now);
  }

  /** Reads the projects again; told whenever the store changes. */
  async refresh(): Promise<void> {
    try {
      this.projects = await this.deps.store.list();
    } catch (error) {
      console.error('[projects] The projects couldn’t be read:', error);
      this.projects = [];
    }
  }

  private find(id: string | null): Project | undefined {
    return id === null ? undefined : this.projects.find((one) => one.id === id);
  }

  /** The project open now, if it is still kept. */
  private open(): Project | undefined {
    return this.find(this.deps.opener.currentId());
  }

  /** Whether an item names a project kept, or a part of the open one. */
  has(itemId: string): boolean {
    const part = projectPartOf(itemId);
    if (part) {
      const project = this.open();
      if (!project || project.id !== part.id) return false;
      const list = part.part === 'file' ? project.files : project.links;
      return part.at < list.length;
    }
    return this.find(projectIdOfItem(itemId)) !== undefined;
  }

  /** A project's name, for its alias and hotkey; null for anything else. */
  titleOf(itemId: string): string | null {
    return this.find(projectIdOfItem(itemId))?.name ?? null;
  }

  /** The open project, as the menu bar shows it; null while none is. */
  menuLine(): ProjectMenuLine | null {
    const project = this.open();
    return project
      ? { id: project.id, name: project.name, colour: project.colour }
      : null;
  }

  /** The ids search lists first while a project is open: its own row, its
   *  files and links, and its recipes. Empty while none is. */
  firstIds(): Set<string> {
    const project = this.open();
    if (!project) return new Set();
    return new Set([
      projectItem(project, true).id,
      ...project.files.map((_, at) =>
        projectPartItemId(project.id, 'file', at),
      ),
      ...project.links.map((_, at) =>
        projectPartItemId(project.id, 'link', at),
      ),
      ...project.recipes.map(recipeItemId),
    ]);
  }

  /** Search's rows: projects by name, and the open project's files and
   *  links. With nothing typed, only those pinned. */
  search(text: string): ScoredItem[] {
    const { pinned, hidden } = this.deps.pins();
    const current = this.deps.opener.currentId();
    const items: LauncherItem[] = this.projects
      .map((project) => projectItem(project, project.id === current))
      .filter(({ id }) => !hidden.includes(id));
    if (!text.trim()) {
      return items
        .filter(({ id }) => pinned.includes(id))
        .map((item) => ({ item, score: 0 }));
    }
    const open = this.open();
    const context = {
      ...this.deps.learnt(),
      now: (this.deps.now ?? Date.now)(),
    };
    return [
      ...rankScored(text, items, context, MAX_PROJECT_ROWS),
      ...(open
        ? rankScored(text, projectPartItems(open), context, MAX_PROJECT_ROWS)
        : []),
    ];
  }

  /**
   * Runs a project's row, or a part's. From the panel or a hotkey, a
   * project opens, closing the one open before; from a link, its row is
   * shown, to be opened with ↵. A part opens only from the panel.
   */
  async run(
    run: Pick<CheckedRun, 'itemId' | 'action'>,
    from: 'panel' | 'hotkey' | 'link',
  ): Promise<RunResult> {
    const part = projectPartOf(run.itemId);
    if (part) {
      if (from !== 'panel') throw new Error('That opens only in the launcher');
      const project = this.open();
      if (!project || project.id !== part.id || !this.has(run.itemId)) {
        throw new Error('That project isn’t open any more');
      }
      if (part.part === 'file') {
        const file = project.files[part.at];
        const app = file.app ? this.deps.pathOf(file.app) : null;
        this.deps.open({ path: file.path, ...(app && { app }) });
      } else {
        this.deps.open({ url: project.links[part.at].url });
      }
      return { kind: 'done', hide: true };
    }
    const project = this.find(projectIdOfItem(run.itemId));
    if (!project) throw new Error('That project isn’t there any more');
    if (run.action === 'edit') return this.editForm(project);
    if (run.action === 'delete') return this.remove(project, from);
    if (run.action !== 'open')
      throw new Error('That can’t be done to a project');
    if (from === 'link') return this.confirmLink(project);
    const busy = this.deps.opener.busy();
    if (busy) return note(busy);
    await this.deps.hidePanel();
    this.deps.opener.switchTo(project.id).catch((error) => {
      console.error('[projects] A project didn’t open:', error);
      this.deps.tell(
        project.name,
        error instanceof Error ? error.message : 'It couldn’t be opened',
      );
    });
    return { kind: 'done', hide: true };
  }

  /** Deletes a project, asked for twice. What it opened stays open, and its
   *  apps, files and links are left alone. Only from the panel, where what
   *  is asked can be seen. */
  private async remove(
    project: Project,
    from: 'panel' | 'hotkey' | 'link',
  ): Promise<RunDone> {
    if (from !== 'panel') {
      throw new Error('That can be done only in the launcher');
    }
    const itemId = projectItemId(project.id);
    if (!this.confirm.ask(`delete ${itemId}`)) {
      return {
        ...note('Press ↵ again to delete this project'),
        confirm: true,
      };
    }
    await this.deps.store.remove(project.id);
    this.deps.forget(itemId);
    await this.refresh();
    if (this.listed) {
      this.deps.views.patch(this.listed, {
        op: 'set-items',
        payload: this.sections(),
      });
    }
    return note('Project deleted');
  }

  /** What a link to a project shows: its row, with what it opens, to be
   *  opened with ↵ as anything else that acts is asked for. */
  private confirmLink(project: Project): RunResult {
    return this.deps.views.push({
      type: 'list',
      title: 'Open Project?',
      sections: [
        {
          title: 'A link asked to open this project. Press ↵ to open it.',
          items: [
            projectItem(project, project.id === this.deps.opener.currentId()),
          ],
        },
      ],
    });
  }

  /** Close Project: puts away what the open project started. */
  async closeOpen(): Promise<RunResult> {
    const project = this.open();
    const id = this.deps.opener.currentId();
    if (!id || !this.deps.opener.isOpen(id)) return note('No project is open');
    await this.deps.hidePanel();
    this.deps.opener.close(id).catch((error) => {
      console.error('[projects] A project didn’t close:', error);
      this.deps.tell(
        project?.name ?? 'Close Project',
        error instanceof Error ? error.message : 'It couldn’t be closed',
      );
    });
    return { kind: 'done', hide: true };
  }

  /** Projects: every one kept, the open one first. */
  view(): RunResult {
    const pushed = this.deps.views.push({
      type: 'list',
      title: PROJECTS_COMMAND.title,
      sections: this.sections(),
    });
    this.listed = pushed.viewId;
    return pushed;
  }

  private sections(): ViewSection[] {
    const current = this.deps.opener.currentId();
    const items = [...this.projects]
      .sort((a, b) => Number(b.id === current) - Number(a.id === current))
      .map((project) => projectItem(project, project.id === current));
    return [
      {
        title:
          items.length === 0
            ? 'No projects yet. Run New Project, or Save as Project to keep what is open now.'
            : undefined,
        items,
      },
    ];
  }

  /** Save as Project: what is open now, to untick and keep. */
  saveForm(): Promise<RunResult> {
    if (!this.deps.saver) throw new Error('That isn’t offered');
    return this.deps.saver.form();
  }

  /** New Project. */
  newForm(): RunResult {
    return this.form(null);
  }

  private editForm(project: Project): RunResult {
    return this.form(project);
  }

  private form(project: Project | null): RunResult {
    return this.deps.views.pushForm(
      {
        type: 'form',
        title: project ? 'Edit Project' : NEW_PROJECT_COMMAND.title,
        submit: 'Save Project',
        fields: projectFormFields(project, this.deps.workLists()),
      },
      async (values): Promise<FormResult> => {
        const taken = this.projects
          .filter((one) => one.id !== project?.id)
          .map(({ name }) => name);
        const read = readProjectForm(values, project, taken);
        if ('errors' in read) return { kind: 'errors', errors: read.errors };
        const saved = await this.deps.store.save(read.project);
        await this.refresh();
        return {
          kind: 'done',
          hide: false,
          toast: `${saved.name} saved`,
          pop: true,
        };
      },
    );
  }
}
