// SPDX-License-Identifier: GPL-3.0-or-later
// Screenshot Finder in the launcher: a grid of the screenshots and screen
// recordings on this Mac, newest first, searched by the text in them as it
// is typed in. ↵ opens the one selected, ⌘↵ shows it in Finder, ⌘C copies
// it, ⌘Y previews it, and ⌘K offers the tools that compress or convert it.
// Clear Out Old Screenshots moves those older than a chosen age to the
// Trash, once the person has seen how many and pressed ↵ again.
//
// What is shown and which are cleared out is decided in
// shared/launcher/screenshotFinder; what there is to show comes from the
// index (../screenshots/indexer.ts), which this only reads. No file is
// touched but by Clear Out, and then only one that is still the capture the
// index knows. No Electron import: what reaches outside is passed in, so
// unit tests can load it.
import {
  type CheckedItem,
  type CheckedRun,
  describeActions,
  orderActions,
} from '../../../shared/launcher/commands';
import { Confirm } from '../../../shared/launcher/confirm';
import type { Effect } from '../../../shared/launcher/effects';
import {
  CAPTURE_ACTIONS,
  CAPTURE_COLUMNS,
  CAPTURE_KEYS,
  CAPTURE_MOST,
  CAPTURE_PAGE,
  CAPTURE_THUMBNAIL_PX,
  CAPTURE_TOOLS,
  captureFilter,
  captureOf,
  captureSections,
  captureThumbnailKey,
  CLEAR_OUT_AGES,
  CLEAR_OUT_COMMAND,
  CLEAR_OUT_DEFAULT,
  clearedOutText,
  clearOutBefore,
  clearOutPicks,
  clearOutQuestion,
  filterBounds,
  NO_CAPTURES,
  SCREENSHOT_FINDER_COMMAND,
  stillThatCapture,
  thumbnailOf,
  weekFirstDay,
} from '../../../shared/launcher/screenshotFinder';
import {
  type CaptureItem,
  captureName,
  type FoundCapture,
  type KnownCapture,
} from '../../../shared/launcher/screenshots';
import type {
  ActionDescriptor,
  RunDone,
  RunResult,
} from '../../../shared/launcher/types';
import type {
  FormResult,
  FormValues,
  GridSection,
} from '../../../shared/launcher/views';
import { statCapture } from '../screenshots/find';
import type { ScreenshotIndexer } from '../screenshots/indexer';
import type { Views } from '../views';

/** The most one answer of thumbnails holds, in characters: well under what
 *  one answer on the socket may be. A face asks again for those left out. */
export const THUMBNAILS_ANSWER = 600_000;

/** The largest thumbnail handed out; a larger one is left out. */
const MAX_THUMBNAIL = 200_000;

/** How many thumbnails are kept in memory, to show again without being
 *  made again. */
const THUMBNAILS_KEPT = 400;

export interface ScreenshotFinderDeps {
  /** The index of captures, which is on while Screenshot Finder is. */
  index: Pick<
    ScreenshotIndexer,
    'isOn' | 'page' | 'capture' | 'olderThan' | 'look'
  >;
  /** Whether the person has turned Screenshot Finder on. */
  enabled: () => boolean;
  views: Pick<Views, 'pushGrid' | 'pushForm' | 'patch'>;
  /** Lists what the screen is to do for the call under way. */
  effects: (...effects: Effect[]) => void;
  /** A file's thumbnail, `px` high, as a data: URL. */
  thumbnail: (file: string, px: number) => Promise<string>;
  /** The tools that are ready for a file, by what it is called. */
  tools: (name: string) => readonly { id: string; name: string }[];
  /** Opens a tool with a file already added. */
  openIn: (toolId: string, file: string) => Promise<RunResult>;
  /** Moves a file to the Trash. */
  trash: (file: string) => Promise<void>;
  /** Says something in a notification. */
  tell: (title: string, body: string) => void;
  locale: () => string;
  /** A capture as it is on disk; null for one that is gone. */
  stat?: (file: string) => Promise<FoundCapture | null>;
  now?: () => number;
}

/** The grid that is open, with what it shows now. */
interface Session {
  viewId: string;
  query: string;
  filter: string | undefined;
  items: CaptureItem[];
  /** Where the index's next page starts; null when it has no more. */
  next: string | null;
}

type CaptureCell = Extract<CheckedItem, { kind: 'capture' }>;

const OFF = 'Screenshot Finder is off. Turn it on in Settings.';

export class ScreenshotFinder {
  private session: Session | null = null;
  /** The captures handed out this show, by the index's number for each. */
  private readonly handed = new Set<number>();
  /** Thumbnails made, by key, the one used longest ago first. */
  private readonly thumbnails = new Map<string, string>();
  /** The second ↵ Clear Out needs, for the same choices and count. */
  private readonly confirm: Confirm;
  /** Whether a clear-out is under way: one at a time. */
  private clearing = false;

  constructor(private readonly deps: ScreenshotFinderDeps) {
    this.confirm = new Confirm(() => this.now());
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private stat(file: string): Promise<FoundCapture | null> {
    return (this.deps.stat ?? statCapture)(file);
  }

  /** Whether it can be used: turned on, and its index open. Throws why
   *  not. */
  private check(): void {
    if (!this.deps.enabled()) throw new Error(OFF);
    if (!this.deps.index.isOn()) {
      throw new Error('Screenshot Finder is still getting ready. Try again.');
    }
  }

  // ---- The grid

  /** Opens the grid, with the newest captures first. */
  open(): RunResult {
    this.check();
    const session: Session = {
      viewId: '',
      query: '',
      filter: undefined,
      items: [],
      next: null,
    };
    this.load(session);
    const pushed = this.deps.views.pushGrid(
      {
        type: 'grid',
        title: SCREENSHOT_FINDER_COMMAND.title,
        columns: CAPTURE_COLUMNS,
        search: 'main',
        searchPlaceholder: 'Search Text in Screenshots…',
        filter: captureFilter(),
        keys: CAPTURE_KEYS.map((key) => ({ ...key, keys: [...key.keys] })),
        empty: NO_CAPTURES,
        sections: this.cells(session),
      },
      (query, filter) => {
        session.query = query;
        session.filter = filter;
        this.load(session);
        return this.cells(session);
      },
    );
    session.viewId = pushed.viewId;
    this.session = session;
    return pushed;
  }

  /** Asks the index for a page: the first for what is typed and chosen,
   *  or the one after those the grid has. */
  private load(session: Session, more = false): void {
    const page = this.deps.index.page({
      query: session.query,
      ...filterBounds(
        session.filter,
        this.now(),
        weekFirstDay(this.deps.locale()),
      ),
      limit: CAPTURE_PAGE,
      ...(more && session.next !== null && { cursor: session.next }),
    });
    session.items = more ? [...session.items, ...page.items] : page.items;
    session.next = session.items.length < CAPTURE_MOST ? page.next : null;
    for (const { id } of page.items) this.handed.add(id);
  }

  private cells(session: Session): GridSection[] {
    return captureSections(
      session.items,
      this.now(),
      weekFirstDay(this.deps.locale()),
      session.next !== null,
    );
  }

  /** Shows the open grid as the index has it now, after captures have
   *  gone. */
  private refresh(): void {
    const { session } = this;
    if (!session || !this.deps.enabled() || !this.deps.index.isOn()) return;
    this.load(session);
    const open = this.deps.views.patch(session.viewId, {
      op: 'set-cells',
      payload: this.cells(session),
    });
    if (!open) this.session = null;
  }

  // ---- What the page asks

  /** Whether a cell is one handed out this show: a capture listed, or the
   *  cell that shows more while there are more. */
  has(itemId: string): boolean {
    if (!this.deps.enabled()) return false;
    const item = captureOf(itemId);
    if (item === null) return false;
    if (item === 'more') return (this.session?.next ?? null) !== null;
    return this.handed.has(item);
  }

  /** The capture behind a cell, as the index has it. */
  private known(id: number): KnownCapture {
    const capture = this.handed.has(id) ? this.deps.index.capture(id) : null;
    if (!capture) throw new Error('That screenshot is no longer there');
    return capture;
  }

  /** The file a cell can be dragged out as; null for any other id. */
  fileOf(itemId: string): string | null {
    const item = captureOf(itemId);
    if (typeof item !== 'number' || !this.has(itemId)) return null;
    return this.deps.index.capture(item)?.path ?? null;
  }

  /** The tools a capture can be sent to: those of its kind that are ready
   *  for a file of its name. */
  private toolsFor(capture: KnownCapture): { id: string; name: string }[] {
    const ready = this.deps.tools(captureName(capture.path));
    return CAPTURE_TOOLS[capture.kind].flatMap(
      (id) => ready.find((tool) => tool.id === id) ?? [],
    );
  }

  /** A cell's actions, as the ⌘K panel lists them. */
  actions(item: CaptureCell): ActionDescriptor[] {
    if (item.id === 'more') {
      return [{ id: 'open', title: 'Show More', group: 'main', shortcut: '↵' }];
    }
    const capture = this.known(item.id);
    const actions = describeActions(item).filter(({ id }) =>
      CAPTURE_ACTIONS.includes(id),
    );
    // After what its keys do: the tools it can be sent to.
    actions.push(
      ...this.toolsFor(capture).map(
        ({ id, name }): ActionDescriptor => ({
          id: 'open-in-tool',
          title: `Open in ${name}`,
          group: 'tools',
          toolId: id,
        }),
      ),
    );
    return orderActions(actions);
  }

  /** Does what the page asked to a cell. */
  async run(run: Extract<CheckedRun, { kind: 'capture' }>): Promise<RunResult> {
    this.check();
    if (run.id === 'more') return this.more();
    const capture = this.known(run.id);
    // Looked at only now that it was picked: it may have gone since the
    // index last looked, which is said while the panel is still there.
    if (!(await this.stat(capture.path))) {
      this.deps.index.look().catch(() => {});
      throw new Error('That screenshot has been moved or deleted');
    }
    const file = capture.path;
    switch (run.action) {
      case 'open':
        this.deps.effects({ kind: 'hide' }, { kind: 'open', path: file });
        return { kind: 'done', hide: true };
      case 'reveal':
        this.deps.effects({ kind: 'hide' }, { kind: 'reveal', paths: [file] });
        return { kind: 'done', hide: true };
      case 'quick-look':
        // The panel stays, behind the preview.
        this.deps.effects({ kind: 'quickLook', path: file });
        return { kind: 'done', hide: false };
      case 'copy-file':
        // Written before the panel goes, as any copy is.
        this.deps.effects({ kind: 'copy', files: [file] }, { kind: 'hide' });
        return { kind: 'done', hide: true };
      case 'open-in-tool': {
        const tool = this.toolsFor(capture).find(({ id }) => id === run.inTool);
        if (!tool) throw new Error('That tool doesn’t take this screenshot');
        return this.deps.openIn(tool.id, file);
      }
      default:
        throw new Error('Not an action for a screenshot');
    }
  }

  /** Adds the index's next page to the grid. */
  private more(): RunDone {
    const { session } = this;
    if (!session || session.next === null) {
      throw new Error('There are no more screenshots to show');
    }
    this.load(session, true);
    this.deps.views.patch(session.viewId, {
      op: 'set-cells',
      payload: this.cells(session),
    });
    return { kind: 'done', hide: false };
  }

  // ---- Thumbnails

  /** Whether a key is one a thumbnail is asked for by. */
  static owns(key: unknown): boolean {
    return thumbnailOf(key) !== null;
  }

  /**
   * The thumbnails of cells handed out this show, by key, as data: URLs.
   * One that can't be made is left out, and so are those that would make
   * the answer too large: a face asks for them again.
   */
  async thumbnailsFor(
    keys: readonly unknown[],
  ): Promise<Record<string, string>> {
    const made: Record<string, string> = {};
    if (!this.deps.enabled()) return made;
    let length = 0;
    for (const key of keys) {
      const id = thumbnailOf(key);
      if (id === null || typeof key !== 'string' || !this.handed.has(id)) {
        continue;
      }
      const picture = await this.thumbnail(key, id);
      if (picture === null) continue;
      if (length + picture.length > THUMBNAILS_ANSWER) break;
      length += picture.length;
      made[key] = picture;
    }
    return made;
  }

  private async thumbnail(key: string, id: number): Promise<string | null> {
    const kept = this.thumbnails.get(key);
    if (kept !== undefined) {
      // Used just now: it is the last to be dropped.
      this.thumbnails.delete(key);
      this.thumbnails.set(key, kept);
      return kept;
    }
    const capture = this.deps.index.capture(id);
    // A key from before the file was written again names a picture that
    // is no more.
    if (!capture || captureThumbnailKey(capture) !== key) return null;
    let picture: string;
    try {
      picture = await this.deps.thumbnail(capture.path, CAPTURE_THUMBNAIL_PX);
    } catch {
      return null;
    }
    if (!picture.startsWith('data:image/') || picture.length > MAX_THUMBNAIL) {
      return null;
    }
    // Turned off while it was made: nothing of a capture is kept.
    if (!this.deps.enabled()) return null;
    this.thumbnails.set(key, picture);
    if (this.thumbnails.size > THUMBNAILS_KEPT) {
      const [oldest] = this.thumbnails.keys();
      this.thumbnails.delete(oldest);
    }
    return picture;
  }

  // ---- Clearing out

  /** The form Clear Out Old Screenshots opens: how old, and whether
   *  recordings go too. */
  clearOutForm(): RunResult {
    this.check();
    return this.deps.views.pushForm(
      {
        type: 'form',
        title: CLEAR_OUT_COMMAND.title,
        submit: 'Move to Trash',
        fields: [
          {
            id: 'age',
            kind: 'dropdown',
            label: 'Older Than',
            value: CLEAR_OUT_DEFAULT,
            options: CLEAR_OUT_AGES.map(({ value, label }) => ({
              value,
              label,
            })),
            hint: 'Screenshots taken longer ago than this are moved to the Trash. You are shown how many first.',
          },
          {
            id: 'recordings',
            kind: 'checkbox',
            label: 'Screen Recordings Too',
            value: false,
          },
        ],
      },
      (values) => this.clearOut(values),
    );
  }

  /**
   * Takes the form: the first time it says how many would go and asks for
   * ↵ again; the second, for the same choices and the same count, it moves
   * them. The index looks at the disk first, so that what is counted is
   * what is there.
   */
  private async clearOut(values: FormValues): Promise<FormResult> {
    this.check();
    if (this.clearing) {
      return {
        kind: 'errors',
        errors: { age: 'Screenshots are still being cleared out.' },
      };
    }
    const before = clearOutBefore(values.age, this.now());
    if (before === null) throw new Error('Not an age to clear out by');
    await this.deps.index.look();
    const picks = clearOutPicks(
      this.deps.index.olderThan(before),
      before,
      values.recordings === true,
    );
    if (picks.length === 0) {
      return {
        kind: 'errors',
        errors: {
          age:
            values.recordings === true
              ? 'No screenshots or recordings are that old.'
              : 'No screenshots are that old.',
        },
      };
    }
    const asked = `${String(values.age)}:${values.recordings === true}:${picks.length}`;
    if (!this.confirm.ask(asked)) {
      return {
        kind: 'done',
        hide: false,
        confirm: true,
        toast: clearOutQuestion(picks),
      };
    }
    // The person may get on with something else: it is said when done.
    this.clearing = true;
    this.moveToTrash(picks)
      .catch((error) => {
        console.error('[launcher] Clearing out screenshots failed:', error);
      })
      .finally(() => {
        this.clearing = false;
      });
    this.deps.effects({ kind: 'hide' });
    return { kind: 'done', hide: true };
  }

  /** Moves each to the Trash that is still the capture it was counted as,
   *  one at a time, and says how it went. */
  private async moveToTrash(picks: readonly KnownCapture[]): Promise<void> {
    let moved = 0;
    let left = 0;
    for (const pick of picks) {
      const found = await this.stat(pick.path);
      // Gone already: there is nothing to move, and nothing to say.
      if (found === null) continue;
      // Another file is there in its place, which is no screen capture.
      if (!stillThatCapture(pick, found)) {
        left += 1;
        continue;
      }
      try {
        await this.deps.trash(pick.path);
        moved += 1;
      } catch {
        left += 1;
      }
    }
    // Those that went leave the index, and the grid if it is open.
    await this.deps.index.look();
    this.refresh();
    this.deps.tell('Old Screenshots Cleared Out', clearedOutText(moved, left));
  }

  // ---- Ending

  /** The panel has hidden: its grid is gone, and no cell of it can be
   *  run. */
  clear(): void {
    this.session = null;
    this.handed.clear();
  }

  /** Turned off: nothing of any capture is kept here either. */
  forget(): void {
    this.clear();
    this.thumbnails.clear();
  }
}
