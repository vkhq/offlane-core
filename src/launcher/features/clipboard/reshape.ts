// SPDX-License-Identifier: GPL-3.0-or-later
// Reshape in the launcher: a view of the ways a text can be reshaped
// (capitals, lines, JSON, encodings, links pulled out), each row with the
// result in its side pane before ↵ pastes it. It opens on a copy in
// Clipboard History, or by its command on the text selected in the app in
// front, or else on what was copied. The three used last come first.
//
// The text lives only as long as its view: nothing reshaped is kept, only
// which reshapes were used last. The reshaping is in shared/text/reshape.ts,
// with no model. No Electron import: what reaches outside is passed in, so
// unit tests can load it.
import {
  clipPreview,
  RESHAPE_VIEW_TITLE,
  reshapeIdOfItem,
  reshapeItemId,
  SECRET_MARKERS,
} from '../../../../shared/launcher/clipboard';
import {
  type CheckedItem,
  type CheckedRun,
  describeActions,
} from '../../../../shared/launcher/commands';
import type { PasteContent } from '../../../../shared/launcher/effects';
import type {
  ActionDescriptor,
  ActionId,
  LauncherItem,
  RunResult,
} from '../../../../shared/launcher/types';
import type { ViewSection } from '../../../../shared/launcher/views';
import {
  MAX_RESHAPE_TEXT,
  type Reshape as ReshapeKind,
  type Reshaped,
  type ReshapeId,
  reshape,
  readUsedReshapes,
  reshapeOrder,
  usedReshape,
} from '../../../../shared/text/reshape';
import type { Views } from '../../views';

/** What using a result needs from outside. */
export interface ReshapeUse {
  /** Whether pasting is possible on this Mac, and whether it can be done
   *  now: Accessibility is allowed, and no password field has the keys. */
  canPaste(): boolean;
  pasteReady(): boolean;
  /** Pastes into the app in front, the panel hidden by then; whether it
   *  was. */
  paste(content: PasteContent): Promise<boolean>;
  /** What is selected in the app in front, or null. */
  selectedText(): Promise<string | null>;
  /** The clipboard: whether it holds data of a type, and its text. */
  has(format: string): Promise<boolean>;
  readText(): Promise<string>;
  writeText(text: string): Promise<void>;
  hidePanel(): Promise<void>;
  /** Says something once the panel has hidden. */
  tell(title: string, body: string): void;
}

export interface ReshapeDeps {
  views: Pick<Views, 'push'>;
  use: ReshapeUse;
  /** Which were used last, the newest first; only this feature changes
   *  them. */
  kept: () => readonly string[];
  keep: (used: ReshapeId[]) => void;
  /** The language capitals and sorting follow, as macOS is set. */
  locale: () => string;
}

/** The text of one open view, and what each reshape made of it. */
interface Session {
  text: string;
  results: Map<ReshapeId, Reshaped>;
  /** The one asked for by name ("pretty json"), shown first. */
  first?: ReshapeId;
}

/** Said where there is no text to reshape. */
export const NOTHING_TO_RESHAPE = 'Select or copy some text first.';

export class ReshapeText {
  /** The view open now. */
  private session: Session | null = null;
  /** The rows handed to the page this show: only those can be acted on. */
  private readonly handed = new Set<string>();

  constructor(private readonly deps: ReshapeDeps) {}

  /**
   * Reshape Text, by its command: the text selected in the app in front,
   * or else what was copied, unless that is marked private (a password).
   * `first`, where a phrase named one, is shown first.
   */
  async openSelected(first?: ReshapeId): Promise<RunResult> {
    const { use } = this.deps;
    // Read only where macOS lets Offlane ask the app in front.
    const selected = use.pasteReady()
      ? ((await use.selectedText().catch(() => null)) ?? '')
      : '';
    if (selected.trim()) return this.open(selected, first);
    const marked = await Promise.all(
      SECRET_MARKERS.map((marker) => use.has(marker)),
    ).then(
      (marks) => marks.some(Boolean),
      () => true,
    );
    if (marked) throw new Error(NOTHING_TO_RESHAPE);
    return this.open(await use.readText().catch(() => ''), first);
  }

  /** The view, on `text`: a copy's, or what was selected; `first` above
   *  the rest. */
  open(text: string, first?: ReshapeId): RunResult {
    if (!text.trim()) throw new Error(NOTHING_TO_RESHAPE);
    if (text.length > MAX_RESHAPE_TEXT) {
      throw new Error(
        `This is too long to reshape: ${MAX_RESHAPE_TEXT.toLocaleString('en-GB')} characters at most.`,
      );
    }
    const locale = this.deps.locale();
    const session: Session = {
      text,
      results: new Map(),
      ...(first && { first }),
    };
    for (const one of reshapeOrder([])) {
      session.results.set(one.id, reshape(one.id, text, locale));
    }
    this.session = session;
    this.handed.clear();
    return this.deps.views.push({
      type: 'list',
      title: RESHAPE_VIEW_TITLE,
      searchPlaceholder: 'Search Reshapes…',
      detail: 'side',
      sections: this.sections(session),
    });
  }

  /** Those used last, then the rest. */
  private sections(session: Session): ViewSection[] {
    const used = new Set<string>(readUsedReshapes(this.deps.kept()));
    const all = reshapeOrder(this.deps.kept());
    const asked = all.filter(({ id }) => id === session.first);
    const order = all.filter(({ id }) => id !== session.first);
    const recent = order.filter(({ id }) => used.has(id));
    const rest = order.filter(({ id }) => !used.has(id));
    const item = (one: ReshapeKind) => this.item(session, one);
    return [
      ...(asked.length > 0 ? [{ items: asked.map(item) }] : []),
      { title: 'Used Lately', items: recent.map(item) },
      { title: recent.length > 0 ? 'More' : 'Reshape', items: rest.map(item) },
    ];
  }

  /** A reshape's row: what it makes of the text, or why it can't. */
  private item(session: Session, one: ReshapeKind): LauncherItem {
    const id = reshapeItemId(one.id);
    this.handed.add(id);
    const result = session.results.get(one.id) ?? { problem: 'Not offered' };
    const actions: ActionId[] = [
      ...(this.deps.use.canPaste() ? (['paste-reshaped'] as const) : []),
      'copy-reshaped',
    ];
    if ('problem' in result) {
      return {
        id,
        source: 'reshape',
        title: one.title,
        keywords: [...one.keywords],
        dimmed: result.problem,
        actions,
        detail: { text: result.problem, metadata: [] },
      };
    }
    const count = [...result.text].length;
    return {
      id,
      source: 'reshape',
      title: one.title,
      keywords: [...one.keywords],
      actions,
      detail: {
        text: clipPreview(result.text),
        metadata: [
          {
            label: 'Result',
            value: `${count.toLocaleString('en-GB')} character${count === 1 ? '' : 's'}`,
          },
        ],
      },
    };
  }

  /** Whether the page was handed this row, for the view open now. */
  has(itemId: string): boolean {
    return this.session !== null && this.handed.has(itemId);
  }

  /** A row's actions, for the ⌘K panel: Paste first, then Copy. */
  actions(item: Extract<CheckedItem, { kind: 'reshape' }>): ActionDescriptor[] {
    const own: readonly ActionId[] = this.deps.use.canPaste()
      ? ['paste-reshaped', 'copy-reshaped']
      : ['copy-reshaped'];
    return describeActions(item)
      .filter(({ id }) => own.includes(id))
      .map(({ shortcut: _was, ...action }, place) => ({
        ...action,
        group: 'main' as const,
        shortcut: place === 0 ? '↵' : '⌘↵',
      }));
  }

  /** Pastes or copies a row's result, and remembers it was used. */
  async run(run: Extract<CheckedRun, { kind: 'reshape' }>): Promise<RunResult> {
    const session = this.session;
    const id = reshapeIdOfItem(run.itemId);
    if (!session || id === null) throw new Error('Open Reshape Text first');
    const result = session.results.get(id);
    if (!result) throw new Error('Open Reshape Text first');
    if ('problem' in result) throw new Error(result.problem);
    this.deps.keep(usedReshape(this.deps.kept(), id));
    const { use } = this.deps;
    switch (run.action) {
      case 'paste-reshaped':
        if (!use.pasteReady()) {
          await use.writeText(result.text);
          return {
            kind: 'done',
            hide: false,
            toast:
              'Copied: press ⌘V. To paste at once, allow Accessibility in Settings',
            thenHide: true,
          };
        }
        await use.hidePanel();
        if (!(await use.paste({ text: result.text }))) {
          await use.writeText(result.text);
          use.tell('Copied', 'It couldn’t be pasted there. Press ⌘V.');
        }
        return { kind: 'done', hide: true };
      case 'copy-reshaped':
        await use.writeText(result.text);
        return {
          kind: 'done',
          hide: false,
          toast: 'Copied: press ⌘V to paste',
          thenHide: true,
        };
      default:
        throw new Error('Not an action for a reshape');
    }
  }

  /** The panel has hidden: the text and what was made of it go. */
  clear(): void {
    this.session = null;
    this.handed.clear();
  }
}
