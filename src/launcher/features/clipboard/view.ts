// Clipboard History in the launcher panel: a list of past copies, newest
// first with pinned ones above, searched in main and narrowed by kind, with
// the selected one's detail at the side; and what can be done with one: copy
// it back, open a link or download its video, open a picture in a tool. The
// page is handed only what it shows: a row's title, the start of its text, a
// thumbnail. Everything else is done by the row's id, which main looks up.
// No Electron import: what reaches outside is passed in, so unit tests can
// load it.
import {
  CLIP_FILTERS,
  CLIP_LABELS,
  clipItemId,
  clipPreview,
  clipTitle,
  isClipKind,
  writeBytes,
} from '../../../../shared/launcher/clipboard';
import { asWebLink } from '../../../../shared/launcher/urls';
import {
  type CheckedItem,
  type CheckedRun,
  describeActions,
  orderActions,
} from '../../../../shared/launcher/commands';
import { Confirm } from '../../../../shared/launcher/confirm';
import type {
  ActionDescriptor,
  ActionId,
  LauncherItem,
  RunResult,
} from '../../../../shared/launcher/types';
import type { ViewSection } from '../../../../shared/launcher/views';
import type { PasteContent } from '../../../../shared/launcher/effects';
import type { Views } from '../../views';
import type { ClipHistory, ClipRow } from './history';
import type { PasteInOrder } from './inOrder';
import type { ReshapeText } from './reshape';
import { JOIN_WITH } from '../../../../shared/launcher/clipboard/inOrder';

/** The most rows in each section of the view. */
const LISTED = 100;
/** The most rows for `c ` in the search. */
const FOUND = 50;

/** What reusing a copy needs from outside the database. */
export interface ClipUse {
  /** Put text, or a picture, on the clipboard. */
  writeText(text: string): Promise<void>;
  writeImage(png: Uint8Array): Promise<void>;
  /** Tells the watcher that what Offlane copies back isn't a new copy. */
  ownCopy(hash: string, kind: 'text' | 'image'): void;
  /** Whether pasting is possible on this Mac, and whether it can be done now:
   *  Accessibility is allowed. */
  canPaste(): boolean;
  pasteReady(): boolean;
  /** Pastes into the app in front, hiding the panel; whether it was. */
  paste(content: PasteContent): Promise<boolean>;
  /** Says something once the panel has hidden. */
  tell(title: string, body: string): void;
  hidePanel(): Promise<void>;
  /** Opens a web link in the browser. */
  openLink(link: string): Promise<void>;
  /** Whether Download Video is turned on. */
  canDownload(): boolean;
  /** Opens Download Video with a link. */
  downloadVideo(link: string): Promise<RunResult>;
  /** The tools for pictures that are there, in order. */
  imageTools(): readonly { id: string; name: string }[];
  /** Opens a picture in one of them, written to a file for it first. */
  openImageIn(toolId: string, png: Buffer): Promise<RunResult>;
  /** Shows text as a QR code; none where codes can't be made. */
  showQrCode?(text: string): Promise<RunResult>;
  /** Reads text aloud; none where it can't be. */
  readAloud?(text: string): Promise<RunResult>;
}

export interface ClipboardViewDeps {
  history: Pick<
    ClipHistory,
    | 'state'
    | 'list'
    | 'body'
    | 'image'
    | 'hashOf'
    | 'touch'
    | 'get'
    | 'setPinned'
    | 'remove'
    | 'removeAll'
  >;
  views: Pick<Views, 'push' | 'patch'>;
  use: ClipUse;
  /** Whether clipboard history is turned on. */
  enabled: () => boolean;
  /** Whether copies are kept in memory only: a pinned one lasts no longer
   *  than the rest then. */
  memoryOnly?: () => boolean;
  /** How dates are written, as macOS is set. */
  locale: () => string;
  /** Paste in Order: the copies picked here, and pasting them. Without
   *  it, nothing is offered for it. */
  inOrder?: Pick<
    PasteInOrder,
    'pick' | 'placeOf' | 'picked' | 'pasteInOrder' | 'together' | 'clearPicks'
  >;
  /** Reshape Text, which a copied text opens in. Without it, it isn't
   *  offered. */
  reshape?: Pick<ReshapeText, 'open'>;
  now?: () => number;
}

export class ClipboardView {
  /** The rows handed to the page this show: only those can be acted on. */
  private readonly handed = new Set<string>();
  /** The view open now, if any, to show changes in. */
  private viewId: string | null = null;
  /** Delete All's second ↵. */
  private readonly confirm: Confirm;

  constructor(private readonly deps: ClipboardViewDeps) {
    this.confirm = new Confirm(deps.now);
  }

  /** Whether it can be listed: on, and open. Throws why not. */
  private check(): void {
    if (!this.deps.enabled()) {
      throw new Error('Clipboard history is off. Turn it on in Settings.');
    }
    const status = this.deps.history.state();
    if (status.state === 'failed') {
      throw new Error(`${status.message} Settings › Launcher can reset it.`);
    }
    if (status.state !== 'open') {
      throw new Error('Clipboard history is still opening. Try again.');
    }
  }

  /** The Clipboard History view, for its command. */
  open(): RunResult {
    this.check();
    const pushed = this.deps.views.push(
      {
        type: 'list',
        title: 'Clipboard History',
        searchPlaceholder: 'Search Clipboard History…',
        search: 'main',
        detail: 'side',
        filter: { label: 'Type', options: CLIP_FILTERS, value: 'all' },
        sections: this.sections('', 'all'),
      },
      (query, filter) => this.sections(query, filter ?? 'all'),
    );
    this.viewId = pushed.viewId;
    return pushed;
  }

  /** Pinned copies, then the rest, of a kind (or all), matching `query`. */
  private sections(query: string, filter: string): ViewSection[] {
    const kinds = isClipKind(filter) ? [filter] : undefined;
    const list = (pinned: boolean) =>
      this.deps.history
        .list({ pinned, kinds, text: query, limit: LISTED })
        .map((row) => this.item(row));
    return [
      { title: 'Pinned', items: list(true) },
      { title: query.trim() ? 'Results' : 'Recent', items: list(false) },
    ];
  }

  /** Copies matching what follows `c ` in the search, pinned ones first;
   *  none while it is off. */
  search(text: string): LauncherItem[] {
    if (!this.deps.enabled() || this.deps.history.state().state !== 'open') {
      return [];
    }
    const list = (pinned: boolean) =>
      this.deps.history.list({ pinned, text, limit: FOUND });
    return [...list(true), ...list(false)]
      .slice(0, FOUND)
      .map((row) => this.item(row));
  }

  /** A copy's row: by its number, with what is shown of it. */
  private item(row: ClipRow): LauncherItem {
    const id = clipItemId(row.id);
    this.handed.add(id);
    const body = this.deps.history.body(row.id) ?? Buffer.alloc(0);
    const text = row.kind === 'image' ? '' : body.toString();
    const metadata = [
      { label: 'Type', value: CLIP_LABELS[row.kind] },
      ...(row.app ? [{ label: 'Application', value: row.app }] : []),
      { label: 'Copied', value: this.when(row.lastUsed) },
      ...(row.created === row.lastUsed
        ? []
        : [{ label: 'First Copied', value: this.when(row.created) }]),
      ...(row.kind === 'image'
        ? [
            { label: 'Dimensions', value: `${row.width} × ${row.height}` },
            { label: 'Size', value: writeBytes(row.size) },
          ]
        : [{ label: 'Size', value: this.characters(text) }]),
      ...(row.pinned
        ? [
            {
              label: 'Pinned',
              value: this.deps.memoryOnly?.()
                ? 'Kept until Offlane quits'
                : 'Kept until deleted',
            },
          ]
        : []),
    ];
    const inOrder = this.deps.inOrder?.placeOf(row.id);
    return {
      id,
      source: 'clip',
      clip: row.kind,
      ...(inOrder && {
        subtitle: `Paste in Order: ${inOrder.place} of ${inOrder.total}`,
      }),
      title:
        row.kind === 'image'
          ? `Image (${row.width} × ${row.height})`
          : clipTitle(text) || 'Blank Text',
      actions: this.actionsOf(row),
      detail:
        row.kind === 'image'
          ? {
              image: `data:image/png;base64,${body.toString('base64')}`,
              metadata,
            }
          : {
              text: clipPreview(text),
              ...(row.kind === 'colour' && { colour: text.trim() }),
              metadata,
            },
    };
  }

  /** What can be done to a copy: copied back, a link opened or its video
   *  downloaded, and Pin or Unpin, as it is. */
  private actionsOf(row: ClipRow): ActionId[] {
    const link = row.kind === 'link';
    const inOrder = this.deps.inOrder;
    const picked = (inOrder?.picked().length ?? 0) > 0;
    return [
      ...(this.deps.use.canPaste() ? (['paste-clip'] as const) : []),
      'copy-clip',
      ...(link ? (['open-link'] as const) : []),
      ...(link && this.deps.use.canDownload()
        ? (['download-video'] as const)
        : []),
      ...((row.kind === 'text' || row.kind === 'link') &&
      this.deps.use.showQrCode
        ? (['show-qr-code'] as const)
        : []),
      ...((row.kind === 'text' || row.kind === 'link') &&
      this.deps.use.readAloud
        ? (['read-aloud'] as const)
        : []),
      ...(this.deps.reshape && row.kind !== 'image'
        ? (['reshape-clip'] as const)
        : []),
      ...(inOrder ? (['pick-clip'] as const) : []),
      ...(picked ? (['paste-in-order', 'paste-together'] as const) : []),
      row.pinned ? 'unpin' : 'pin',
      'delete-clip',
      'delete-all-clips',
    ];
  }

  /** "Today at 14:05", as the Mac writes dates. */
  private when(at: number): string {
    const now = (this.deps.now ?? Date.now)();
    const options: Intl.DateTimeFormatOptions = {
      dateStyle: 'medium',
      timeStyle: 'short',
    };
    let format: Intl.DateTimeFormat;
    try {
      format = new Intl.DateTimeFormat(this.deps.locale(), options);
    } catch {
      format = new Intl.DateTimeFormat('en-GB', options);
    }
    const day = (time: number) => new Date(time).toDateString();
    const time = new Intl.DateTimeFormat(format.resolvedOptions().locale, {
      timeStyle: 'short',
    }).format(at);
    if (day(at) === day(now)) return `Today at ${time}`;
    if (day(at) === day(now - 86_400_000)) return `Yesterday at ${time}`;
    return format.format(at);
  }

  private characters(text: string): string {
    const count = [...text].length;
    let written: string;
    try {
      written = count.toLocaleString(this.deps.locale());
    } catch {
      written = String(count);
    }
    return `${written} character${count === 1 ? '' : 's'}`;
  }

  /** Whether the page was handed this row this show. */
  has(itemId: string): boolean {
    return this.handed.has(itemId) && this.deps.enabled();
  }

  /** A copy's actions, for the ⌘K panel. */
  actions(item: Extract<CheckedItem, { kind: 'clip' }>): ActionDescriptor[] {
    const row = this.deps.history.get(item.id);
    if (!row) throw new Error('That copy has been deleted');
    const own = this.actionsOf(row);
    const picked = this.deps.inOrder?.placeOf(row.id) ?? null;
    const actions = describeActions(item)
      .filter(({ id }) => own.includes(id))
      .map((action, place) =>
        place === 0 ? { ...action, shortcut: '↵' } : action,
      )
      .flatMap((action): ActionDescriptor[] => {
        if (action.id === 'pick-clip' && picked) {
          return [{ ...action, title: 'Remove from Paste in Order' }];
        }
        // One for each way of joining them, by its choice.
        if (action.id === 'paste-together') {
          return Object.entries(JOIN_WITH).map(([choice, { title }]) => ({
            ...action,
            title,
            choice,
          }));
        }
        return [action];
      });
    const afterCopy = actions.findIndex(({ id }) => id === 'copy-clip') + 1;
    if (row.kind !== 'image') return actions;
    // After Copy: the tools a picture can be opened in.
    actions.splice(
      afterCopy,
      0,
      ...this.deps.use.imageTools().map(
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

  /** Does what the page asked to a copy, by its id. */
  async run(run: Extract<CheckedRun, { kind: 'clip' }>): Promise<RunResult> {
    this.check();
    const row = this.deps.history.get(run.id);
    if (!row) throw new Error('That copy has been deleted');
    switch (run.action) {
      case 'paste-clip':
        return this.paste(row);
      case 'copy-clip':
        return this.copy(row);
      case 'open-link': {
        const link = this.linkOf(row);
        await this.deps.use.hidePanel();
        await this.deps.use.openLink(link);
        return { kind: 'done', hide: true };
      }
      case 'show-qr-code': {
        const text = this.deps.history.body(row.id)?.toString();
        if (
          (row.kind !== 'text' && row.kind !== 'link') ||
          !text ||
          !this.deps.use.showQrCode
        ) {
          throw new Error('That copy can’t be shown as a QR code');
        }
        return this.deps.use.showQrCode(text);
      }
      case 'read-aloud': {
        const text = this.deps.history.body(row.id)?.toString();
        if (
          (row.kind !== 'text' && row.kind !== 'link') ||
          !text ||
          !this.deps.use.readAloud
        ) {
          throw new Error('That copy can’t be read aloud');
        }
        return this.deps.use.readAloud(text);
      }
      case 'download-video':
        if (!this.deps.use.canDownload()) {
          throw new Error('Download Video is off. Turn it on in Settings.');
        }
        return this.deps.use.downloadVideo(this.linkOf(row));
      case 'open-in-tool': {
        const tool = this.deps.use
          .imageTools()
          .find(({ id }) => id === run.inTool);
        if (row.kind !== 'image' || !tool) {
          throw new Error('That tool doesn’t take this copy');
        }
        const png = await this.deps.history.image(row.id);
        if (!png) throw new Error('That picture has been deleted');
        return this.deps.use.openImageIn(tool.id, png);
      }
      case 'pick-clip': {
        if (!this.deps.inOrder) throw new Error('Not an action for a copy');
        const picked = this.deps.inOrder.pick(row.id);
        this.refresh();
        return {
          kind: 'done',
          hide: false,
          toast: picked
            ? `Added to Paste in Order: ${this.deps.inOrder.picked().length}`
            : 'Removed from Paste in Order',
        };
      }
      case 'reshape-clip': {
        const text =
          row.kind === 'image' ? null : this.deps.history.body(row.id);
        if (!this.deps.reshape || !text) {
          throw new Error('Only a copied text can be reshaped');
        }
        return this.deps.reshape.open(text.toString());
      }
      case 'paste-in-order':
        if (!this.deps.inOrder) throw new Error('Not an action for a copy');
        return this.deps.inOrder.pasteInOrder();
      case 'paste-together':
        if (!this.deps.inOrder) throw new Error('Not an action for a copy');
        return this.deps.inOrder.together(run.inChoice);
      case 'pin':
      case 'unpin':
        this.deps.history.setPinned(run.id, run.action === 'pin');
        this.refresh();
        return {
          kind: 'done',
          hide: false,
          toast: run.action === 'pin' ? 'Pinned' : 'Unpinned',
        };
      case 'delete-clip':
        await this.deps.history.remove(run.id);
        this.refresh();
        return { kind: 'done', hide: false, toast: 'Deleted' };
      case 'delete-all-clips': {
        if (!this.confirm.ask('delete all')) {
          return {
            kind: 'done',
            hide: false,
            confirm: true,
            toast: 'Press ↵ again to delete every copy, pinned ones too',
          };
        }
        const gone = await this.deps.history.removeAll();
        this.refresh();
        return {
          kind: 'done',
          hide: false,
          toast: `Deleted ${gone} ${gone === 1 ? 'copy' : 'copies'}`,
        };
      }
      default:
        throw new Error('Not an action for a copy');
    }
  }

  /**
   * Puts a copy back on the clipboard, and moves it to the top. The watcher
   * is told first, so it doesn't take it for a new copy. The panel says to
   * paste, then hides.
   */
  private async copy(
    row: ClipRow,
    toast = 'Copied: press ⌘V to paste',
  ): Promise<RunResult> {
    const { hash, content } = await this.contentOf(row);
    if ('png' in content) {
      this.deps.use.ownCopy(hash, 'image');
      await this.deps.use.writeImage(content.png);
    } else {
      this.deps.use.ownCopy(hash, 'text');
      await this.deps.use.writeText(content.text);
    }
    this.deps.history.touch(hash);
    return { kind: 'done', hide: false, toast, thenHide: true };
  }

  /** Pastes a copy into the app in front, and moves it to the top. Copies it
   *  instead, if that isn't allowed or can't be done. */
  private async paste(row: ClipRow): Promise<RunResult> {
    if (!this.deps.use.pasteReady()) {
      return this.copy(
        row,
        'Copied: press ⌘V. To paste at once, allow Accessibility in Settings',
      );
    }
    const { hash, content } = await this.contentOf(row);
    if (await this.deps.use.paste(content)) {
      this.deps.history.touch(hash);
      return { kind: 'done', hide: true };
    }
    await this.copy(row);
    await this.deps.use.hidePanel();
    this.deps.use.tell('Copied', 'It couldn’t be pasted there. Press ⌘V.');
    return { kind: 'done', hide: true };
  }

  private async contentOf(
    row: ClipRow,
  ): Promise<{ hash: string; content: PasteContent }> {
    const { history } = this.deps;
    const hash = history.hashOf(row.id);
    if (!hash) throw new Error('That copy has been deleted');
    if (row.kind === 'image') {
      const png = await history.image(row.id);
      if (!png) throw new Error('That picture has been deleted');
      return { hash, content: { png } };
    }
    const text = history.body(row.id);
    if (!text) throw new Error('That copy has been deleted');
    return { hash, content: { text: text.toString() } };
  }

  /** A link's web address, checked again: only http and https open. */
  private linkOf(row: ClipRow): string {
    const link =
      row.kind === 'link'
        ? asWebLink(this.deps.history.body(row.id)?.toString() ?? '')
        : null;
    if (!link) throw new Error('Not a web link');
    return link;
  }

  /** Shows a change in the open view; the page searches it again. */
  private refresh(): void {
    if (this.viewId === null) return;
    if (
      !this.deps.views.patch(this.viewId, {
        op: 'set-items',
        payload: this.sections('', 'all'),
      })
    ) {
      this.viewId = null;
    }
  }

  /** The panel has hidden: what was handed out is forgotten. */
  clear(): void {
    this.handed.clear();
    this.viewId = null;
    this.deps.inOrder?.clearPicks();
  }
}
