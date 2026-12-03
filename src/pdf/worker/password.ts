// Opens a locked PDF in the reader with its password.
//
// The document is normally open already, locked, from asking to open it.
// A reader started afresh after a crash knows nothing yet, so the document
// is opened first from its path, as an open ask would. A wrong password
// leaves it locked and says so; nothing about the password is ever said
// back, and it is kept only in this process's memory (see open.ts).
//
// No Electron import.
import path from 'node:path';

import { type AskWork, WorkFailure } from './context';
import {
  NOT_OPEN,
  answerOpen,
  describe,
  forget,
  heldDocument,
  heldFacts,
  unlockHeld,
} from './open';

export const answerUnlock: AskWork<'unlock'> = async (ask, context) => {
  const { doc } = ask;
  const name = path.basename(ask.path);
  if (heldFacts(doc)?.path !== ask.path) {
    const opened = await answerOpen(
      { do: 'open', doc, path: ask.path },
      context,
    );
    // One that opens without a password, or not at all, is told as it is.
    if (opened.state !== 'locked') return opened;
  }
  const before = heldFacts(doc);
  if (!before) throw new WorkFailure(NOT_OPEN);
  if (!(await unlockHeld(doc, ask.password))) {
    return { state: 'locked', id: doc, name };
  }
  const document = await heldDocument(doc);
  const told = await describe(document, doc, name, before.bytes, {
    signal: context.signal,
    neededPassword: before.neededPassword,
  });
  // As when opening: one that can't be shown isn't kept open.
  if (told.state === 'failed') forget(doc);
  return told;
};
