import { asWebLink, COPIED_LINK_ID } from '../../../shared/launcher/urls';

/**
 * The web link on the clipboard, looked for each time the launcher shows and
 * forgotten when it hides. Only here is the link known: the page is told
 * which site it is on. No Electron import, so unit tests can load it.
 */
export class CopiedLink {
  private link: string | null = null;
  /** Which show a read is for: one that ends after its show is dropped. */
  private show = 0;

  constructor(
    private readonly readText: () => Promise<string>,
    /** Whether Download Video is on. The clipboard isn't read if not. */
    private readonly wanted: () => boolean,
    private readonly found: (link: string) => void,
  ) {}

  async look(): Promise<void> {
    this.clear();
    const show = this.show;
    if (!this.wanted()) return;
    try {
      const link = asWebLink(await this.readText());
      if (!link || show !== this.show) return;
      this.link = link;
      this.found(link);
    } catch (error) {
      console.warn('[launcher] The clipboard could not be read:', error);
    }
  }

  clear(): void {
    this.show += 1;
    this.link = null;
  }

  /** The link behind the copied link's row, while it is offered. */
  lookup(itemId: string): string | null {
    return itemId === COPIED_LINK_ID && this.wanted() ? this.link : null;
  }
}
