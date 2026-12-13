// SPDX-License-Identifier: GPL-3.0-or-later
// A list whose rows may be ended, kept true while it is open: a row goes once
// what it stands for has ended, and offers Force End once it hasn't. No
// Electron import, so unit tests load it.
import type { ActionId } from '../../../shared/launcher/types';
import type { ViewSection } from '../../../shared/launcher/views';
import type { EndNews } from '../../system/endProcess';
import type { Views } from '../views';

export class EndedRows {
  private open: { viewId: string; sections: ViewSection[] } | null = null;

  constructor(private readonly views: Pick<Views, 'patch'>) {}

  /** The list now open, as it was shown. */
  shown(viewId: string, sections: ViewSection[]): void {
    this.open = { viewId, sections };
  }

  /** How an ending went, for the row it was of: it goes, or it offers what
   *  it may do now. */
  told(itemId: string, news: EndNews, offers: () => ActionId[]): void {
    const open = this.open;
    if (!open) return;
    open.sections = open.sections
      .map((section) => ({
        ...section,
        items: section.items.flatMap((item) =>
          item.id !== itemId
            ? [item]
            : news.kind === 'still-running'
              ? [{ ...item, actions: offers() }]
              : [],
        ),
      }))
      .filter(({ items }) => items.length > 0);
    this.views.patch(open.viewId, { op: 'set-items', payload: open.sections });
  }

  clear(): void {
    this.open = null;
  }
}
