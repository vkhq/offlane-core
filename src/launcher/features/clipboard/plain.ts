// SPDX-License-Identifier: GPL-3.0-or-later
// Paste as Plain Text: what was copied goes into the app in front as its
// text alone, by the same paste the launcher's other rows use. It keeps
// nothing and needs no clipboard history, and from its hotkey no panel. No
// Electron import: what reaches outside is passed in, so unit tests can
// load it.
import {
  plainPaste,
  SECRET_MARKERS,
} from '../../../../shared/launcher/clipboard';
import type { PasteContent } from '../../../../shared/launcher/effects';
import type { RunResult } from '../../../../shared/launcher/types';

export interface PlainPasteDeps {
  /** Whether the clipboard holds data of this type; reads nothing. */
  has(format: string): Promise<boolean>;
  readText(): Promise<string>;
  /** Whether pasting can be done now: Accessibility is allowed, and no
   *  password field has the keys. */
  pasteReady(): boolean;
  /** Pastes into the app in front, the panel hidden by then; whether it
   *  was. */
  paste(content: PasteContent): Promise<boolean>;
  /** Puts text on the clipboard, with nothing else. */
  writeText(text: string): Promise<void>;
  /** Tells clipboard history that this text, put back by Offlane, isn't a
   *  new copy. */
  ownCopy(text: string): void;
  hidePanel(): Promise<void>;
  /** Says something once the panel has hidden. */
  tell(title: string, body: string): void;
}

/** Whether what was copied is marked never to be read: a password, say. If
 *  that can't be told, it is taken to be. */
const concealed = (deps: Pick<PlainPasteDeps, 'has'>) =>
  Promise.all(SECRET_MARKERS.map((marker) => deps.has(marker))).then(
    (marks) => marks.some(Boolean),
    () => true,
  );

/**
 * Pastes the text that was copied, without its formatting. Where pasting
 * isn't allowed or can't be done, the text is left on the clipboard, plain,
 * for ⌘V. Throws, with why, when there is nothing it may paste.
 */
export async function pastePlain(deps: PlainPasteDeps): Promise<RunResult> {
  // Putting a password back without its marker would let anything that
  // keeps copies keep it. It has no formatting to lose anyway.
  if (await concealed(deps)) {
    throw new Error(
      'What was copied is marked private, so it is left as it is. Press ⌘V to paste it.',
    );
  }
  const content = plainPaste(await deps.readText());
  if (!content) throw new Error('There is no text on the clipboard');
  deps.ownCopy(content.text);
  if (deps.pasteReady()) {
    if (await deps.paste(content)) return { kind: 'done', hide: true };
    await deps.writeText(content.text);
    deps.tell('Copied', 'It couldn’t be pasted there. Press ⌘V.');
    return { kind: 'done', hide: true };
  }
  await deps.writeText(content.text);
  await deps.hidePanel();
  deps.tell(
    'Copied as Plain Text',
    'Press ⌘V. To paste at once, allow Accessibility in Settings.',
  );
  return { kind: 'done', hide: true };
}
