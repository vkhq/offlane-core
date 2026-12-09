// SPDX-License-Identifier: GPL-3.0-or-later
// Typed Expansions in the launcher: which keywords there are to watch for,
// and, when one is typed in an app, the snippet filled in and handed to the
// screen to put in its place (an `expand` effect). The tweak that turns it
// on (src/tweaks/typedExpansions.ts) gives the input monitor the triggers
// and passes its matches here; the snippets stay with Snippets, their one
// owner. One expansion is carried out at a time, in the order typed.
// No Electron import: what reaches outside is passed in, so unit tests can
// load it.
import {
  expandsIn,
  expansionEffect,
  type ExpansionSettings,
  type KeywordEntry,
  lettersFor,
  readTriggerId,
  typedForm,
} from '../../../shared/launcher/expansions';
import type { Effect } from '../../../shared/launcher/effects';
import type { InputMatch } from '../../../shared/input/rules';
import type { Snippets } from './snippets';

/** What happened to one match, for the tests and the log. */
export type ExpandOutcome =
  | 'expanded'
  /** Not one of its triggers, or a snippet gone or changed since. */
  | 'unknown'
  /** In an app it is off in. */
  | 'off-here'
  /** A password field has the keyboard, or keys can't be pressed. */
  | 'not-now'
  /** The snippet can't be filled in without the launcher. */
  | 'refused'
  /** The screen couldn't paste it. */
  | 'failed'
  /** It was turned off meanwhile. */
  | 'stopped';

export interface ExpansionsDeps {
  snippets: Pick<Snippets, 'keywordEntries' | 'onKeywords' | 'expansion'>;
  /** Whether keys can be pressed and pasted in the app in front now:
   *  Accessibility is allowed, and no password field has the keyboard. */
  pasteReady: () => boolean;
  /** Whether a password field, say, has the keyboard to itself now. */
  secureInput: () => boolean;
  /** Has the screen carry the expansion out; whether it was pasted. */
  carryOut: (effect: Extract<Effect, { kind: 'expand' }>) => Promise<boolean>;
  /** Says something to the person. */
  tell: (title: string, body: string) => void;
  log?: (message: string) => void;
}

const TITLE = 'Typed Expansions';

export class TypedExpansions {
  /** Each expansion waits for the one before. */
  private queue: Promise<unknown> = Promise.resolve();
  /** Rises as it is turned off, so expansions waiting go no further. */
  private turn = 0;

  constructor(private readonly deps: ExpansionsDeps) {}

  private log(message: string): void {
    (this.deps.log ?? console.warn)(`[expansions] ${message}`);
  }

  /** The snippets with a keyword: none while the launcher is off. */
  entries(): KeywordEntry[] {
    return this.deps.snippets.keywordEntries();
  }

  /** Calls `fn` whenever the keywords may have changed; gives back what
   *  stops it. */
  onChange(fn: () => void): () => void {
    return this.deps.snippets.onKeywords(fn);
  }

  /** It was turned off: expansions waiting are dropped. */
  cancel(): void {
    this.turn++;
  }

  /** A trigger matched where it was typed: expands it, after any before. */
  expand(
    match: InputMatch,
    settings: ExpansionSettings,
  ): Promise<ExpandOutcome> {
    const turn = this.turn;
    const next = this.queue.then(() => this.expandNow(match, settings, turn));
    this.queue = next.catch(() => {});
    return next;
  }

  private async expandNow(
    match: InputMatch,
    settings: ExpansionSettings,
    turn: number,
  ): Promise<ExpandOutcome> {
    if (turn !== this.turn) return 'stopped';
    const trigger = match.kind === 'expand' ? readTriggerId(match.id) : null;
    if (!trigger) return 'unknown';
    // The monitor was told the apps it is off in; looked at again here, as
    // the settings may have changed since the match.
    if (!expandsIn(match.app, settings)) return 'off-here';
    if (this.deps.secureInput() || !this.deps.pasteReady()) return 'not-now';
    const entry = this.entries().find(({ id }) => id === trigger.snippet);
    if (!entry) return 'unknown';
    const typed = typedForm(entry.keyword, trigger.variant);
    // A form that is no longer watched for: the keyword changed meanwhile.
    if (trigger.variant !== 'k' && settings.letters === 'exact') {
      return 'unknown';
    }
    const answer = await this.deps.snippets.expansion(entry.id);
    if (turn !== this.turn) return 'stopped';
    if ('refused' in answer) {
      this.deps.tell(TITLE, answer.refused);
      return 'refused';
    }
    const effect = expansionEffect(
      answer.filled,
      typed,
      lettersFor(trigger.variant, settings.letters),
      match.ended,
    );
    if (!effect) return 'unknown';
    // Asked again: filling it in may have taken a while.
    if (this.deps.secureInput()) return 'not-now';
    let pasted = false;
    try {
      pasted = await this.deps.carryOut(effect);
    } catch (error) {
      this.log(`The screen failed: ${describe(error)}`);
    }
    if (pasted) return 'expanded';
    this.deps.tell(TITLE, 'It couldn’t be expanded there.');
    return 'failed';
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
