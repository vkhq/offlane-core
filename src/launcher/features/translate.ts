// SPDX-License-Identifier: GPL-3.0-or-later
// Translate in the launcher: a view whose search field is the text, with
// one row under it for the translation, made a moment after the typing
// stops. Its filter is the language translated into; the source is
// detected until the person chooses one. It starts with what is selected
// in the app in front, if anything is, and then the translation can be
// put in its place. Two languages can be saved as a command of their own.
//
// Nothing translated is kept: the text lives only as long as its view,
// and only the language last translated into and the saved pairs are
// remembered. The work goes to whichever engine translates on this Mac,
// one request at a time, and one under way is let finish: stopping an
// engine half way costs more than its answer. No Electron import: what
// reaches outside is passed in, so unit tests can load it.
import {
  type CheckedItem,
  type CheckedRun,
  describeActions,
  ITEM_ACTIONS,
} from '../../../shared/launcher/commands';
import { Confirm } from '../../../shared/launcher/confirm';
import type { PasteContent } from '../../../shared/launcher/effects';
import { rankScored } from '../../../shared/launcher/rank';
import { languageLabel } from '../../../shared/helper/reasons';
import {
  afterAnswer,
  assumedSource,
  Debounce,
  DETECT_LANGUAGE,
  directionLine,
  firstTarget,
  FROM_TITLE,
  languageOptions,
  MAX_TRANSLATE_PAIRS,
  MAX_TRANSLATE_TEXT,
  MAX_TRANSLATION_SHOWN,
  pairItemId,
  pairTitle,
  sameLanguages,
  sameTongue,
  SELECTION_TOO_LONG,
  sourceOf,
  sourceRowId,
  sourceRowOf,
  sourceToAsk,
  swapLanguages,
  TO_LABEL,
  TRANSLATE_NOT_READY,
  TRANSLATE_WAIT_MS,
  translateFailure,
  type TranslateKept,
  type TranslatePair,
  type TranslateState,
  TRANSLATION_ID,
  translationKey,
  translationTitle,
  type WaitTimers,
} from '../../../shared/launcher/translate';
import type {
  ActionDescriptor,
  ActionId,
  LauncherItem,
  RunDone,
  RunResult,
  ScoredItem,
} from '../../../shared/launcher/types';
import type { ViewSection } from '../../../shared/launcher/views';
import { HelperError } from '../../helper/run';
import type { Learnt } from '../search';
import type { Views } from '../views';

/** What translates: the engine this Mac runs translations on now. */
export interface TranslationEngine {
  /** The languages it translates between; none while no engine can run. */
  languages(): readonly string[];
  /** Whether its languages are models downloaded in Offlane, not macOS's
   *  own: where to add one is said differently. */
  downloaded(): boolean;
  /** Translates `texts` into `to`, from `from` or, for null, from the
   *  language it finds them in, which it answers with. */
  translate(
    request: { from: string | null; to: string; texts: string[] },
    signal: AbortSignal,
  ): Promise<{ from: string; texts: string[] }>;
}

/** What using a translation needs from outside. */
export interface TranslateUse {
  /** Whether pasting is possible on this Mac, and whether it can be done
   *  now: Accessibility is allowed. */
  canPaste(): boolean;
  pasteReady(): boolean;
  /** Pastes into the app in front, the panel hidden by then; whether it
   *  was pasted. */
  paste(content: PasteContent): Promise<boolean>;
  /** What is selected in the app in front, or null. */
  selectedText(): Promise<string | null>;
  writeText(text: string): Promise<void>;
  hidePanel(): Promise<void>;
  /** Says something once the panel has hidden. */
  tell(title: string, body: string): void;
}

export interface TranslateDeps {
  engine: TranslationEngine;
  views: Pick<Views, 'push' | 'patch'>;
  use: TranslateUse;
  /** What is remembered, which only this feature changes. */
  kept: () => TranslateKept;
  keep: (kept: TranslateKept) => void;
  /** A saved pair is gone: its alias, hotkey and ranking go with it. */
  forget: (itemId: string) => void;
  /** The languages the person reads, in the system's order. */
  preferred: () => readonly string[];
  /** What the launcher learnt from use, with the aliases given. */
  learnt: () => Learnt;
  recordUse: (itemId: string, query: string) => void;
  /** The wait after typing, and its timers: a test's own. */
  waitMs?: number;
  timers?: WaitTimers;
  now?: () => number;
}

/** What came of translating one text between two languages. */
type Answer = { key: string } & (
  | { translation: string; from: string | null; assumed: boolean }
  | { problem: string }
);

/** One open view. */
interface Session {
  viewId: string;
  state: TranslateState;
  /** It started with what was selected, which a translation can replace. */
  selection: boolean;
  /** The answer made last. */
  answer: Answer | null;
  wait: Debounce;
  /** The translation under way. */
  working: Promise<void> | null;
  /** The text or its languages changed while one was under way. */
  again: boolean;
  closed: boolean;
}

/** The most pairs found for what is typed in the launcher's search. */
const FOUND = 8;

export class Translate {
  /** The view acted on: the one opened or typed in last. */
  private current: Session | null = null;
  private readonly sessions = new Set<Session>();
  /** The rows of the list a source is chosen from, as handed out. */
  private readonly handed = new Set<string>();
  /** Stops what is asked of the engine when the launcher is turned off. */
  private stopping = new AbortController();
  /** Delete Command's second ↵. */
  private readonly confirm: Confirm;

  constructor(private readonly deps: TranslateDeps) {
    this.confirm = new Confirm(deps.now);
  }

  // ---- The view

  /**
   * Opens the view: with a saved pair's languages, or the language used
   * last and the source detected. What is selected in the app in front is
   * its text to start with. Refused while nothing can translate, and for
   * a pair this Mac no longer translates.
   */
  async open(pair?: TranslatePair): Promise<RunResult> {
    const { engine, use } = this.deps;
    const languages = engine.languages();
    if (languages.length === 0) throw new Error(TRANSLATE_NOT_READY);
    if (
      pair &&
      !(languages.includes(pair.from) && languages.includes(pair.to))
    ) {
      throw new Error(
        `${pairTitle(pair)} can’t be translated on this Mac now.`,
      );
    }
    const to =
      pair?.to ??
      firstTarget(languages, this.deps.preferred(), this.deps.kept().to);
    if (!to) throw new Error(TRANSLATE_NOT_READY);
    // Read only where macOS lets Offlane ask the app in front.
    const selected = use.pasteReady()
      ? ((await use.selectedText().catch(() => null)) ?? '').trim()
      : '';
    const tooLong = selected.length > MAX_TRANSLATE_TEXT;
    const text = tooLong ? '' : selected;
    const session: Session = {
      viewId: '',
      state: { text, picked: pair?.from ?? null, detected: null, to },
      selection: text !== '',
      answer: null,
      wait: new Debounce(
        () => this.work(session),
        this.deps.waitMs ?? TRANSLATE_WAIT_MS,
        this.deps.timers,
      ),
      working: null,
      again: false,
      closed: false,
    };
    // Said in the view's own row, until something is typed.
    if (tooLong) {
      session.answer = {
        key: translationKey(session.state),
        problem: SELECTION_TOO_LONG,
      };
    }
    const pushed = this.deps.views.push(
      {
        type: 'list',
        title: pair ? pairTitle(pair) : 'Translate',
        searchPlaceholder: 'Type Something to Translate…',
        search: 'main',
        detail: 'side',
        filter: {
          label: TO_LABEL,
          options: languageOptions(languages, this.deps.preferred()),
          value: to,
        },
        maxLength: MAX_TRANSLATE_TEXT,
        ...(text && { query: text }),
        sections: this.sections(session),
      },
      (query, filter) => this.typed(session, query, filter),
      { maxQuery: MAX_TRANSLATE_TEXT },
    );
    session.viewId = pushed.viewId;
    this.sessions.add(session);
    this.current = session;
    // What it starts with isn't typed: there is nothing to wait for.
    if (text) void this.work(session);
    return pushed;
  }

  /** The text or the language translated into has changed, in the view's
   *  field or its filter: its row as it stands now, the translation to
   *  follow in a patch once the typing has stopped a moment. */
  private typed(
    session: Session,
    query: string,
    filter: string | undefined,
  ): ViewSection[] {
    if (session.closed) return [];
    this.current = session;
    const to = filter ?? session.state.to;
    if (to !== session.state.to) {
      // Remembered for the next time the view opens.
      this.deps.keep({ ...this.deps.kept(), to });
    }
    session.state = { ...session.state, text: query, to };
    if (session.answer?.key !== translationKey(session.state)) {
      session.wait.call();
    } else {
      session.wait.cancel();
    }
    return this.sections(session);
  }

  /**
   * Translates what the view holds now, unless that is what was answered
   * last. One request at a time: a change meanwhile is translated once
   * this one has ended, never beside it.
   */
  private work(session: Session): Promise<void> {
    if (session.closed) return Promise.resolve();
    if (session.working) {
      session.again = true;
      return session.working;
    }
    const state = session.state;
    const key = translationKey(state);
    if (session.answer?.key === key) return Promise.resolve();
    const working = this.translate(state)
      .then((answer) => {
        if (session.closed) return;
        session.answer = { key, ...answer };
        if (translationKey(session.state) !== key) return;
        if ('from' in answer && answer.from) {
          session.state = afterAnswer(session.state, answer.from);
        }
        this.show(session);
      })
      // Nothing of what was typed goes in the log.
      .catch(() => console.error('[launcher] A translation couldn’t be shown'))
      .finally(() => {
        session.working = null;
        // Not while more is still being typed: its own wait asks then.
        if (session.again && !session.wait.pending()) {
          session.again = false;
          void this.work(session);
        }
        session.again = false;
      });
    session.working = working;
    return working;
  }

  /** One text, translated or not, with why not in the person's words. */
  private async translate(
    state: TranslateState,
  ): Promise<
    | { translation: string; from: string | null; assumed: boolean }
    | { problem: string }
  > {
    const { engine } = this.deps;
    const text = state.text.trim();
    const from = sourceToAsk(state);
    if (text === '') return { translation: '', from, assumed: false };
    if (from && sameTongue(from, state.to)) {
      return { problem: sameLanguages(state.to) };
    }
    const ask = async (source: string | null) => {
      const answer = await engine.translate(
        { from: source, to: state.to, texts: [text] },
        this.stopping.signal,
      );
      const translation = answer.texts[0];
      if (typeof translation !== 'string') throw new Error('No translation');
      return { translation, from: answer.from };
    };
    try {
      return { ...(await ask(from)), assumed: false };
    } catch (error) {
      const code = error instanceof HelperError ? error.code : null;
      // A word or two is too little to tell a language by: the one found
      // last, or one of the person's own, is assumed, and said to be.
      if (from === null && code === 'language-unsupported') {
        const guess = assumedSource(
          state.to,
          [state.detected, ...this.deps.preferred()],
          engine.languages(),
        );
        if (guess) {
          try {
            return { ...(await ask(guess)), assumed: true };
          } catch {
            // Said as the first failure: the guess was ours, not theirs.
          }
        }
      }
      const problem =
        code === null && engine.languages().length === 0
          ? TRANSLATE_NOT_READY
          : translateFailure(code, from, state.to, engine.downloaded());
      return { problem: problem ?? 'Cancelled.' };
    }
  }

  /** Shows the view's row as it is now. */
  private show(session: Session): void {
    if (session.closed) return;
    const open = this.deps.views.patch(session.viewId, {
      op: 'set-items',
      payload: this.sections(session),
    });
    if (!open) this.close(session);
  }

  /** The view's one row: the translation of what it holds, or that it is
   *  on its way, or why there is none. */
  private sections(session: Session): ViewSection[] {
    const { state } = session;
    const answer =
      session.answer?.key === translationKey(state) ? session.answer : null;
    const metadata = (assumed: boolean) => {
      const from = sourceOf(state);
      return [
        {
          label: 'From',
          value: !from
            ? DETECT_LANGUAGE
            : state.picked
              ? languageLabel(from)
              : `${languageLabel(from)} (${assumed ? 'Assumed' : 'Detected'})`,
        },
        { label: TO_LABEL, value: languageLabel(state.to) },
      ];
    };
    const row = (
      title: string,
      more: Partial<LauncherItem>,
      assumed = false,
    ): LauncherItem => ({
      id: TRANSLATION_ID,
      source: 'translation',
      title,
      subtitle: directionLine(state, assumed),
      actions: this.actionsOf(session),
      detail: { metadata: metadata(assumed) },
      ...more,
    });
    if (answer && 'problem' in answer) {
      return [
        {
          items: [
            row('No Translation', {
              subtitle: answer.problem,
              detail: { text: answer.problem, metadata: metadata(false) },
            }),
          ],
        },
      ];
    }
    if (state.text.trim() === '') {
      return [{ items: [row('Type Something to Translate', {})] }];
    }
    if (!answer) return [{ items: [row('Translating…', {})] }];
    const same = answer.from !== null && sameTongue(answer.from, state.to);
    return [
      {
        items: [
          row(
            translationTitle(answer.translation),
            {
              ...(same && {
                subtitle: `Already in ${languageLabel(state.to)}`,
              }),
              detail: {
                text: answer.translation.slice(0, MAX_TRANSLATION_SHOWN),
                metadata: metadata(answer.assumed),
              },
            },
            answer.assumed,
          ),
        ],
      },
    ];
  }

  /** What can be done in a view now, the first being what ↵ does: with
   *  text, its translation is put in place of what was selected, pasted
   *  or copied; the languages are always there to change. */
  private actionsOf(session: Session): ActionId[] {
    const { state } = session;
    const answer =
      session.answer?.key === translationKey(state) ? session.answer : null;
    const failed = answer !== null && 'problem' in answer;
    const use =
      state.text.trim() !== '' && !failed
        ? ([
            ...(session.selection && this.deps.use.canPaste()
              ? (['replace-selection'] as const)
              : []),
            ...(this.deps.use.canPaste()
              ? (['paste-translation'] as const)
              : []),
            'copy-translation',
          ] satisfies ActionId[])
        : [];
    return [
      ...use,
      // First where there is nothing to use: choosing the source is what
      // most often puts a failure right.
      ...(use.length === 0 ? (['choose-source'] as const) : []),
      'swap-languages',
      ...(use.length === 0 ? [] : (['choose-source'] as const)),
      'save-pair',
    ];
  }

  /** The translation of what the view holds now, waited for: one still
   *  to be asked for is asked for at once. Throws why there is none. */
  private async settled(session: Session): Promise<string> {
    for (let tries = 0; tries < 20; tries += 1) {
      if (session.closed) throw new Error('That view has closed');
      session.wait.cancel();
      const key = translationKey(session.state);
      if (session.answer?.key === key) {
        if ('problem' in session.answer)
          throw new Error(session.answer.problem);
        if (session.answer.translation === '') {
          throw new Error('Type something to translate first');
        }
        return session.answer.translation;
      }
      await this.work(session);
    }
    throw new Error('That couldn’t be translated. Try again.');
  }

  // ---- What the page asks

  /** Whether a row is one main has out now: the view's, one of the list a
   *  source is chosen from, or a pair still saved. */
  has(itemId: string): boolean {
    if (itemId === TRANSLATION_ID) return this.current !== null;
    if (sourceRowOf(itemId) !== undefined) return this.handed.has(itemId);
    return this.pairs().some((pair) => pairItemId(pair) === itemId);
  }

  /** A saved pair's name, for its alias and hotkey; null once it is gone. */
  titleOf(itemId: string): string | null {
    const pair = this.pairs().find((one) => pairItemId(one) === itemId);
    return pair ? pairTitle(pair) : null;
  }

  /** A row's actions, as the ⌘K panel lists them: only those it has. */
  actions(
    item: Extract<CheckedItem, { kind: 'translation' | 'translate-pair' }>,
  ): ActionDescriptor[] {
    const all = describeActions(item);
    if (item.kind === 'translate-pair') return all;
    const own: readonly ActionId[] =
      item.itemId === TRANSLATION_ID
        ? this.current
          ? this.actionsOf(this.current)
          : []
        : ['use-language'];
    return own.flatMap((id, place) => {
      const action = all.find((one) => one.id === id);
      if (!action) return [];
      // ↵ does the first, whichever that is for this row; ⌘↵ copies.
      const shortcut =
        place === 0 ? '↵' : id === 'copy-translation' ? '⌘↵' : undefined;
      const { shortcut: _was, ...rest } = action;
      return [{ ...rest, group: 'main', ...(shortcut && { shortcut }) }];
    });
  }

  /** Does what the page asked to one of the view's rows. */
  async run(
    run: Extract<CheckedRun, { kind: 'translation' }>,
  ): Promise<RunResult> {
    const chosen = sourceRowOf(run.itemId);
    if (chosen !== undefined) {
      if (run.action !== 'use-language') {
        throw new Error('Not an action for a language');
      }
      return this.useSource(chosen);
    }
    const session = this.current;
    if (!session || session.closed) throw new Error('Open Translate first');
    switch (run.action) {
      case 'replace-selection':
        if (!session.selection) throw new Error('Nothing was selected');
        return this.paste(session, true);
      case 'paste-translation':
        return this.paste(session, false);
      case 'copy-translation': {
        await this.deps.use.writeText(await this.settled(session));
        return { kind: 'done', hide: false, toast: 'Copied', thenHide: true };
      }
      case 'swap-languages':
        return this.swap(session);
      case 'choose-source':
        return this.sourceList(session);
      case 'save-pair':
        return this.savePair(session);
      default:
        throw new Error('Not an action for a translation');
    }
  }

  /**
   * Pastes the translation into the app in front, where it takes the
   * place of what is selected there. Without Accessibility it is copied
   * instead, and that is said; what was selected can't be replaced
   * without it, and that is said as what it needs.
   */
  private async paste(session: Session, replace: boolean): Promise<RunDone> {
    const { use } = this.deps;
    if (!use.pasteReady()) {
      if (replace) {
        throw new Error(
          'Replacing the selected text needs Accessibility. Allow it in Settings › Launcher.',
        );
      }
      await use.writeText(await this.settled(session));
      return {
        kind: 'done',
        hide: false,
        toast:
          'Copied: press ⌘V. To paste at once, allow Accessibility in Settings',
        thenHide: true,
      };
    }
    const text = await this.settled(session);
    await use.hidePanel();
    if (!(await use.paste({ text }))) {
      await use.writeText(text);
      use.tell('Copied', 'It couldn’t be pasted there. Press ⌘V.');
    }
    return { kind: 'done', hide: true };
  }

  /** Swaps the languages, the translation becoming the text: the face is
   *  told what its field and filter hold now, and the row follows. */
  private async swap(session: Session): Promise<RunDone> {
    // The source may still be on its way; with nothing typed, or nothing
    // translated, the languages alone are swapped.
    let translation = '';
    if (session.state.text.trim() !== '') {
      translation = await this.settled(session).catch(() => '');
    }
    const swapped = swapLanguages(session.state, translation);
    if (!swapped) {
      throw new Error('Choose the language with Translate From… first');
    }
    if (!this.deps.engine.languages().includes(swapped.to)) {
      throw new Error(
        `Nothing can be translated into ${languageLabel(swapped.to)} here.`,
      );
    }
    session.state = swapped;
    session.wait.cancel();
    this.deps.keep({ ...this.deps.kept(), to: swapped.to });
    this.deps.views.patch(session.viewId, {
      op: 'set-search',
      payload: { query: swapped.text, filter: swapped.to },
    });
    void this.work(session);
    this.show(session);
    return { kind: 'done', hide: false };
  }

  /** The list a source is chosen from: detecting it, then each language,
   *  the person's own first. The page filters it. */
  private sourceList(session: Session): RunResult {
    const row = (language: string | null): LauncherItem => {
      const id = sourceRowId(language);
      this.handed.add(id);
      const now = session.state.picked === language;
      return {
        id,
        source: 'translation',
        title: language ? languageLabel(language) : DETECT_LANGUAGE,
        ...(now && { subtitle: 'Chosen Now' }),
        actions: ['use-language'],
      };
    };
    this.handed.clear();
    return this.deps.views.push({
      type: 'list',
      title: FROM_TITLE,
      searchPlaceholder: 'Search Languages…',
      sections: [
        {
          items: [
            row(null),
            ...languageOptions(
              this.deps.engine.languages(),
              this.deps.preferred(),
            ).map(({ value }) => row(value)),
          ],
        },
      ],
    });
  }

  /** Takes the source chosen from that list, for the view it was opened
   *  from: null has it detected again. */
  private useSource(language: string | null): RunDone {
    const session = this.current;
    if (!session || session.closed) throw new Error('Open Translate first');
    if (language !== null && !this.deps.engine.languages().includes(language)) {
      throw new Error('That language isn’t offered any more');
    }
    session.state = { ...session.state, picked: language, detected: null };
    session.wait.cancel();
    void this.work(session);
    this.show(session);
    return { kind: 'done', hide: false, pop: true };
  }

  // ---- Saved pairs

  private pairs(): readonly TranslatePair[] {
    return this.deps.kept().pairs;
  }

  /** Saves the view's two languages as a command of their own. The source
   *  must be known: chosen, or found for what was typed. */
  private async savePair(session: Session): Promise<RunDone> {
    if (!sourceOf(session.state) && session.state.text.trim() !== '') {
      await this.settled(session).catch(() => undefined);
    }
    const from = sourceOf(session.state);
    if (!from) {
      throw new Error(
        'Choose the language with Translate From… first, or type something',
      );
    }
    const pair = { from, to: session.state.to };
    if (sameTongue(pair.from, pair.to)) {
      throw new Error(sameLanguages(pair.to));
    }
    const kept = this.deps.kept();
    const id = pairItemId(pair);
    if (kept.pairs.some((one) => pairItemId(one) === id)) {
      return {
        kind: 'done',
        hide: false,
        toast: `“${pairTitle(pair)}” is already saved`,
      };
    }
    if (kept.pairs.length >= MAX_TRANSLATE_PAIRS) {
      throw new Error(
        `There can be ${MAX_TRANSLATE_PAIRS} saved translations at most`,
      );
    }
    this.deps.keep({ ...kept, pairs: [...kept.pairs, pair] });
    return {
      kind: 'done',
      hide: false,
      toast: `Saved “${pairTitle(pair)}”: find it by name, and give it a hotkey with ⌘K`,
      slow: true,
    };
  }

  /** The saved pairs matching what is typed in the launcher's search. */
  search(text: string): ScoredItem[] {
    const pairs = this.pairs();
    if (!text.trim() || pairs.length === 0) return [];
    return rankScored(
      text,
      pairs.map((pair) => this.pairItem(pair)),
      { ...this.deps.learnt(), now: (this.deps.now ?? Date.now)() },
      FOUND,
    );
  }

  private pairItem(pair: TranslatePair): LauncherItem {
    return {
      id: pairItemId(pair),
      source: 'translate-pair',
      title: pairTitle(pair),
      subtitle: 'Translate',
      keywords: ['translate', 'translation'],
      actions: [...ITEM_ACTIONS['translate-pair']],
    };
  }

  /** Runs a saved pair, or deletes it once that is asked for twice. */
  async runPair(
    run: Extract<CheckedRun, { kind: 'translate-pair' }>,
  ): Promise<RunResult> {
    const id = run.itemId;
    const pair = this.pairs().find((one) => pairItemId(one) === id);
    if (!pair) throw new Error('That saved translation isn’t there any more');
    switch (run.action) {
      case 'run': {
        const opened = await this.open(pair);
        this.deps.recordUse(id, run.query);
        return opened;
      }
      case 'delete-pair': {
        if (!this.confirm.ask(`delete ${id}`)) {
          return {
            kind: 'done',
            hide: false,
            confirm: true,
            toast: 'Press ↵ again to delete this command',
          };
        }
        const kept = this.deps.kept();
        this.deps.keep({
          ...kept,
          pairs: kept.pairs.filter((one) => pairItemId(one) !== id),
        });
        // Nothing of it is left: its short name, its hotkey, its ranking.
        this.deps.forget(id);
        return { kind: 'done', hide: false, toast: 'Command deleted' };
      }
      default:
        throw new Error('Not an action for a saved translation');
    }
  }

  // ---- Ending

  private close(session: Session): void {
    session.closed = true;
    session.wait.cancel();
    session.answer = null;
    session.state = { ...session.state, text: '', detected: null };
    this.sessions.delete(session);
    if (this.current === session) this.current = null;
  }

  /** The panel has hidden: its views are gone, and what they held with
   *  them. A translation under way ends on its own, and is dropped. */
  clear(): void {
    for (const session of this.sessions) this.close(session);
    this.handed.clear();
  }

  /** The launcher is off: nothing more is asked of the engine for it. */
  stop(): void {
    this.clear();
    this.stopping.abort();
    this.stopping = new AbortController();
  }
}
