// SPDX-License-Identifier: GPL-3.0-or-later
// Colour Schemes: the one owner of which scheme is in use, which of its two
// sets is used, and the schemes the person made or was given, kept in
// launcher.json and forgotten with it on Reset. Whatever asks is not
// trusted: a scheme from a page, a file or a link is checked whole, and
// refused, saying why, if it is badly formed or its text can't be read. It
// draws nothing: a face is told the list as it stands and draws by it. No
// Electron import, so unit tests can load it.
import { randomUUID } from 'node:crypto';

import {
  schemeFromFileText,
  schemeFromLink,
} from '../../../shared/launcher/scheme';
import {
  type SchemeState,
  schemesView,
  type SchemesView,
  withAdded,
  withAppearance,
  withChanged,
  withChosen,
  withRemoved,
} from '../../../shared/launcher/schemeList';
import type { LauncherStore } from '../store';

/** A scheme to bring in: its file's text, or the link that packs it. */
export type SchemeImport = { text: unknown } | { link: unknown };

/** The list as a change left it, and the scheme the change was to. */
export interface SchemeSaved {
  view: SchemesView;
  id: string;
}

export interface SchemesDeps {
  store: Pick<LauncherStore, 'schemes' | 'saveSchemes'>;
  /** The schemes as they are listed, where that may differ from what is
   *  kept: a folder being taken in shows only once it is all in. */
  listed?: () => Readonly<SchemeState>;
  /** The list changed: whoever draws by it is told. */
  changed?: (view: SchemesView) => void;
  /** An id for a new scheme; one of its own making by default. */
  newId?: () => string;
}

export class Schemes {
  private readonly newId: () => string;

  constructor(private readonly deps: SchemesDeps) {
    this.newId =
      deps.newId ?? (() => `custom-${randomUUID().replaceAll('-', '')}`);
  }

  /** Every scheme, Offlane's own first, and what is in use. */
  view(): SchemesView {
    return schemesView(this.deps.listed?.() ?? this.deps.store.schemes());
  }

  /** Keeps what a change came to, and tells of it. A change that is
   *  refused throws before this, so nothing is kept of it. */
  private keep(next: SchemeState): SchemesView {
    this.deps.store.saveSchemes(next);
    const view = this.view();
    this.deps.changed?.(view);
    return view;
  }

  private add(raw: unknown): SchemeSaved {
    const id = this.newId();
    return {
      view: this.keep(withAdded(this.deps.store.schemes(), raw, id)),
      id,
    };
  }

  /** Changes the person's scheme `id`, or with no id adds a new one. */
  save(id: unknown, raw: unknown): SchemeSaved {
    if (id === undefined) return this.add(raw);
    const view = this.keep(withChanged(this.deps.store.schemes(), id, raw));
    return { view, id: id as string };
  }

  /** Removes one of the person's schemes; if it was in use, Offlane's own
   *  is. */
  remove(id: unknown): SchemesView {
    return this.keep(withRemoved(this.deps.store.schemes(), id));
  }

  /** Adds the scheme a file's text or a link holds. It is never put in
   *  use: anything can make a file or a link. */
  importFrom(from: SchemeImport): SchemeSaved {
    return this.add(
      'link' in from
        ? schemeFromLink(from.link)
        : schemeFromFileText(from.text),
    );
  }

  /** Puts a scheme in use, changes which of its two sets is used, or
   *  both: both are checked before either is kept. */
  switchTo(to: { id?: unknown; appearance?: unknown }): SchemesView {
    let next = this.deps.store.schemes();
    if (to.id !== undefined) next = withChosen(next, to.id);
    if (to.appearance !== undefined) {
      next = withAppearance(next, to.appearance);
    }
    return this.keep(next);
  }

  /** The store was emptied from elsewhere (Reset): whoever draws is told
   *  the launcher is its own colours again. */
  forgotten(): void {
    this.deps.changed?.(this.view());
  }
}
