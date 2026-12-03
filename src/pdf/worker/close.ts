// Closes a PDF the reader has open, and forgets how to open it again.
//
// No Electron import.
import type { AskWork } from './context';
import { forget } from './open';

export const answerClose: AskWork<'close'> = async (ask) => {
  forget(ask.doc);
  return null;
};
