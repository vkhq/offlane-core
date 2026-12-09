// SPDX-License-Identifier: GPL-3.0-or-later
// Character Finder in the launcher: a grid of every emoji and named symbol,
// searched by name as it is typed in, with ↵ to paste the one selected into
// the app in front and ⌘C to copy it. A skin tone is chosen once, for every
// character that takes one, and a person can give any character search
// words of their own.
//
// What is shown is decided in shared/launcher/characters; this holds the
// grids that are open, does what is asked of a cell, and has what is kept
// (those used lately, the tone, the person's words) saved by its one
// owner, the launcher's store. No Electron import: what reaches outside is
// passed in, so unit tests can load it.
import {
  type CheckedItem,
  type CheckedRun,
  describeActions,
} from '../../../shared/launcher/commands';
import {
  type CharacterKept,
  clearRecents,
  KEYWORD_REFUSALS,
  setOwnKeywords,
  usedCharacter,
} from '../../../shared/launcher/characters/kept';
import { characterLanguages } from '../../../shared/launcher/characters/language';
import {
  type CharacterMatch,
  searchCharacters,
} from '../../../shared/launcher/characters/search';
import {
  CHARACTER_BASE,
  type CharacterSet,
  characterSet,
  ENGLISH_NAMES,
} from '../../../shared/launcher/characters/set';
import {
  takesSkinTone,
  withoutSkinTone,
} from '../../../shared/launcher/characters/skinTone';
import {
  CHARACTER_COLUMNS,
  CHARACTER_FINDER_COMMAND,
  characterActions,
  characterCells,
  characterKeys,
  characterOf,
  groupFilter,
  NO_CHARACTERS,
  skinToneCells,
  skinToneOf,
  wordsTyped,
} from '../../../shared/launcher/characters/view';
import type { PasteContent } from '../../../shared/launcher/effects';
import type {
  ActionDescriptor,
  ActionId,
  RunDone,
  RunResult,
} from '../../../shared/launcher/types';
import type { FormResult, GridSection } from '../../../shared/launcher/views';
import type { Views } from '../views';

/** What using a character needs from outside. */
export interface CharactersUse {
  /** Whether pasting is possible on this Mac, and whether it can be done
   *  now: Accessibility is allowed. */
  canPaste(): boolean;
  pasteReady(): boolean;
  /** Pastes into the app in front, the panel hidden by then; whether it
   *  was pasted. */
  paste(content: PasteContent): Promise<boolean>;
  writeText(text: string): Promise<void>;
  hidePanel(): Promise<void>;
  /** Says something once the panel has hidden. */
  tell(title: string, body: string): void;
}

export interface CharactersDeps {
  views: Pick<Views, 'pushGrid' | 'pushForm' | 'patch'>;
  use: CharactersUse;
  /** What is remembered, which only this feature changes. */
  kept: () => CharacterKept;
  keep: (kept: CharacterKept) => void;
  /** The languages the person reads, in the system's order. */
  preferred: () => readonly unknown[];
  /** The file of names for a language other than English, as it was read,
   *  or null. Without it every name is English. */
  names?: (language: string) => unknown;
}

/** One open grid of characters, with what it shows now. */
interface Session {
  viewId: string;
  query: string;
  filter: string | undefined;
}

type CharacterItem = Extract<CheckedItem, { kind: 'character' }>;

export class Characters {
  private readonly sessions = new Set<Session>();
  /** The cells of the grid a skin tone is chosen from, as handed out. */
  private readonly tones = new Set<string>();
  /** The set as named for the Mac's language, made when it is first
   *  needed and again only if that language changes. */
  private made: { languages: string; set: CharacterSet } | null = null;

  constructor(private readonly deps: CharactersDeps) {}

  /** Every character, named in English and in the Mac's language where
   *  there are names for it. */
  private set(): CharacterSet {
    const languages = characterLanguages(this.deps.preferred());
    const key = languages.join(',');
    if (this.made?.languages !== key) {
      const names = languages.map((language) =>
        language === 'en'
          ? ENGLISH_NAMES
          : (this.deps.names?.(language) ?? null),
      );
      // A file that isn't there or isn't for these characters is left out.
      this.made = { languages: key, set: characterSet(CHARACTER_BASE, names) };
    }
    return this.made.set;
  }

  // ---- The grid

  /** Opens the grid: the characters used lately, then every group. */
  open(): RunResult {
    const session: Session = { viewId: '', query: '', filter: undefined };
    const set = this.set();
    const pushed = this.deps.views.pushGrid(
      {
        type: 'grid',
        title: CHARACTER_FINDER_COMMAND.title,
        columns: CHARACTER_COLUMNS,
        search: 'main',
        searchPlaceholder: 'Search Emoji and Symbols…',
        filter: groupFilter(set),
        keys: characterKeys(this.deps.use.canPaste()),
        empty: NO_CHARACTERS,
        sections: this.cells(session),
      },
      (query, filter) => {
        session.query = query;
        session.filter = filter;
        return this.cells(session);
      },
    );
    session.viewId = pushed.viewId;
    this.sessions.add(session);
    return pushed;
  }

  private cells(session: Session): GridSection[] {
    return characterCells(
      this.set(),
      this.deps.kept(),
      session.query,
      session.filter,
    );
  }

  /** Shows every open grid as it is now, after what is kept has changed:
   *  a tone, a word, or which were used lately. */
  private refresh(): void {
    for (const session of this.sessions) {
      const open = this.deps.views.patch(session.viewId, {
        op: 'set-cells',
        payload: this.cells(session),
      });
      if (!open) this.sessions.delete(session);
    }
  }

  // ---- What the page asks

  /** Whether a cell is one main has out now: a character there is, while a
   *  grid is open, or a cell of the grid a tone is chosen from. */
  has(itemId: string): boolean {
    if (this.tones.has(itemId)) return true;
    const item = characterOf(itemId);
    return (
      item !== null &&
      item.row !== 'tone' &&
      this.sessions.size > 0 &&
      this.set().byForm.has(item.character)
    );
  }

  /** What can be done to a cell now, the first being what ↵ does. */
  private offered(item: Pick<CharacterItem, 'character' | 'row'>): ActionId[] {
    if (item.row === 'tone') return ['use-skin-tone'];
    return characterActions({
      canPaste: this.deps.use.canPaste(),
      toned: takesSkinTone(this.set(), item.character),
      recents: this.deps.kept().recents.length > 0,
    });
  }

  /** A cell's actions, as the ⌘K panel lists them: only those it has. */
  actions(item: CharacterItem): ActionDescriptor[] {
    const all = describeActions(item);
    return this.offered(item).flatMap((id, place) => {
      const action = all.find((one) => one.id === id);
      if (!action) return [];
      // ↵ does the first, whichever that is here; ⌘C copies beside it.
      const { shortcut: key, ...rest } = action;
      const shortcut = place === 0 ? '↵' : key === '↵' ? undefined : key;
      return [{ ...rest, group: 'main', ...(shortcut && { shortcut }) }];
    });
  }

  /** Does what the page asked to a cell. */
  async run(
    run: Extract<CheckedRun, { kind: 'character' }>,
  ): Promise<RunResult> {
    const { character, action } = run;
    if (!this.set().byForm.has(character)) {
      throw new Error('That character isn’t one Character Finder lists');
    }
    if (!this.offered(run).includes(action)) {
      throw new Error('Not an action for this character');
    }
    switch (action) {
      case 'paste-character':
        return this.paste(character);
      case 'copy-character':
        return this.copy(character);
      case 'set-skin-tone':
        return this.toneGrid(character);
      case 'use-skin-tone':
        return this.useTone(character);
      case 'set-character-words':
        return this.wordsForm(character);
      case 'clear-recent-characters':
        this.deps.keep(clearRecents(this.deps.kept()));
        this.refresh();
        return { kind: 'done', hide: false, toast: 'Used Lately cleared' };
      default:
        throw new Error('Not an action for this character');
    }
  }

  /** Remembers a character as used, in the form it was used in. */
  private used(character: string): void {
    this.deps.keep(usedCharacter(this.deps.kept(), this.set(), character));
  }

  /**
   * Pastes the character into the app in front. Without Accessibility it
   * is copied instead, and that is said; so it is where the app in front
   * won't take it, as while a password is being typed.
   */
  private async paste(character: string): Promise<RunDone> {
    const { use } = this.deps;
    if (!use.pasteReady()) {
      await use.writeText(character);
      this.used(character);
      this.refresh();
      return {
        kind: 'done',
        hide: false,
        toast:
          'Copied: press ⌘V. To paste at once, allow Accessibility in Settings',
        thenHide: true,
      };
    }
    await use.hidePanel();
    if (!(await use.paste({ text: character }))) {
      await use.writeText(character);
      use.tell('Copied', 'It couldn’t be pasted there. Press ⌘V.');
    }
    this.used(character);
    return { kind: 'done', hide: true };
  }

  private async copy(character: string): Promise<RunDone> {
    await this.deps.use.writeText(character);
    this.used(character);
    this.refresh();
    return { kind: 'done', hide: false, toast: 'Copied', thenHide: true };
  }

  // ---- Skin tone

  /** The grid a tone is chosen from: the character with none, and in each
   *  tone. */
  private toneGrid(character: string): RunResult {
    const cells = skinToneCells(this.set(), character);
    this.tones.clear();
    for (const { id } of cells) this.tones.add(id);
    return this.deps.views.pushGrid({
      type: 'grid',
      title: 'Skin Tone',
      columns: cells.length,
      keys: [
        { keys: ['↵'], action: 'use-skin-tone', label: 'Use This Skin Tone' },
      ],
      sections: [{ cells }],
    });
  }

  /** Takes the tone of the form chosen, for every character that takes
   *  one, and goes back to the grid, which shows them in it. */
  private useTone(form: string): RunDone {
    const tone = skinToneOf(this.set(), form);
    if (tone === undefined) throw new Error('That character has no skin tones');
    this.deps.keep({ ...this.deps.kept(), tone });
    this.tones.clear();
    this.refresh();
    return { kind: 'done', hide: false, pop: true, toast: 'Skin tone chosen' };
  }

  // ---- The person's own search words

  private wordsForm(character: string): RunResult {
    const set = this.set();
    const plain = withoutSkinTone(set, character);
    const name = set.byForm.get(plain)?.name ?? '';
    return this.deps.views.pushForm(
      {
        type: 'form',
        title: `Search Words for ${plain}`,
        submit: 'Save Search Words',
        fields: [
          {
            id: 'words',
            kind: 'tags',
            label: 'Search Words',
            value: (this.deps.kept().own[plain] ?? []).join(', '),
            placeholder: 'hooray, well done',
            hint: `Your own words to find “${name}” by, besides its name. Leave it empty for none.`,
          },
        ],
      },
      (values) => this.saveWords(plain, String(values.words)),
    );
  }

  private saveWords(character: string, typed: string): FormResult {
    const words = wordsTyped(typed);
    const next = setOwnKeywords(this.deps.kept(), this.set(), character, words);
    if (!next.ok) {
      return { kind: 'errors', errors: { words: KEYWORD_REFUSALS[next.why] } };
    }
    this.deps.keep(next.kept);
    this.refresh();
    return {
      kind: 'done',
      hide: false,
      pop: true,
      toast: words.length > 0 ? 'Search words saved' : 'Search words removed',
    };
  }

  // ---- Found by name while typing in another app

  /** The characters a name finds, best first, as the grid would find
   *  them: with the person's own words, tone and those used lately. */
  find(name: string, limit: number): CharacterMatch[] {
    return searchCharacters(this.set(), name, this.deps.kept(), limit);
  }

  /** A character put in place of its name, remembered as used; nothing for
   *  one Character Finder doesn't list. */
  usedByName(character: string): void {
    if (!this.set().byForm.has(character)) return;
    this.used(character);
    this.refresh();
  }

  // ---- Ending

  /** The panel has hidden: its grids are gone. */
  clear(): void {
    this.sessions.clear();
    this.tones.clear();
  }
}
