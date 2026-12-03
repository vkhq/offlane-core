// How the PDF worker answers main, as a job worker or as the reader. Each
// message is checked before anything is done with it, and an answer only
// ever names the job or ask it is for. index.ts joins this to the process's
// channel to main; tests call it directly.
//
// No Electron import.
import { secretWords } from '../../../shared/pdf/jobs';
import {
  CANCELLED,
  type FromJob,
  type FromReader,
  askSecrets,
  checkToJob,
  checkToReader,
  isMessageId,
} from '../messages';
import { failureWords } from './context';
import { answerAsk, runJob } from './dispatch';

/** Sends a message to main. */
export type Send = (message: unknown) => void;

/** The id of a message that failed its check, if it has a usable one, so
 *  main can be told at once rather than wait. */
function idOf(raw: unknown): string | null {
  const id = (raw as { id?: unknown } | null)?.id;
  return isMessageId(id) ? id : null;
}

/**
 * A job worker's handler for what main sends: it runs one job, the first it
 * is given, and answers for that job alone. Main ends the process after.
 */
export function serveJob(send: Send): (raw: unknown) => void {
  const say = (message: FromJob) => send(message);
  let busy = false;
  return (raw) => {
    if (busy) return;
    const message = checkToJob(raw);
    if (!message) {
      const id = idOf(raw);
      if (id)
        say({ type: 'failed', id, message: 'Offlane can’t work on this PDF.' });
      return;
    }
    busy = true;
    const { id, job, dir, secrets } = message;
    const controller = new AbortController();
    let work: Promise<FromJob>;
    try {
      work = runJob(job, {
        dir,
        secrets,
        signal: controller.signal,
        progress: (percent) => {
          if (!Number.isFinite(percent)) return;
          say({
            type: 'progress',
            id,
            percent: Math.min(100, Math.max(0, percent)),
          });
        },
      }).then((result) => ({ type: 'done', id, result }));
    } catch (error) {
      work = Promise.reject(error);
    }
    work
      .catch(
        (error: unknown): FromJob => ({
          type: 'failed',
          id,
          message: failureWords(error, secretWords(secrets)),
        }),
      )
      .then(say)
      .catch(() => {
        // Main has gone; there is no one to tell.
      });
  };
}

/**
 * The reader's handler for what main sends: asks are answered one after
 * another, in the order sent, each with how much memory this process is
 * using. One cancelled is told to stop, and answered "Cancelled".
 */
export function serveReader(
  send: Send,
  memory: () => number = () => process.memoryUsage().rss,
): (raw: unknown) => void {
  const say = (message: FromReader) => send(message);
  const asked = new Map<string, AbortController>();
  let queue: Promise<void> = Promise.resolve();
  return (raw) => {
    const message = checkToReader(raw);
    if (!message) {
      const id = idOf(raw);
      if (id) {
        say({
          type: 'failed',
          id,
          message: 'Offlane can’t read this PDF.',
          memory: memory(),
        });
      }
      return;
    }
    if (message.type === 'cancel') {
      asked.get(message.id)?.abort();
      return;
    }
    const { id, ask } = message;
    // The same id twice would mix up two answers.
    if (asked.has(id)) return;
    const controller = new AbortController();
    asked.set(id, controller);
    const answer = async (): Promise<FromReader> => {
      try {
        if (controller.signal.aborted) throw new Error(CANCELLED);
        const value = await answerAsk(ask, { signal: controller.signal });
        if (controller.signal.aborted) throw new Error(CANCELLED);
        return { type: 'answer', id, value, memory: memory() };
      } catch (error) {
        return {
          type: 'failed',
          id,
          message: controller.signal.aborted
            ? CANCELLED
            : failureWords(error, askSecrets(ask)),
          memory: memory(),
        };
      } finally {
        asked.delete(id);
      }
    };
    queue = queue
      .then(answer)
      .then(say)
      .catch(() => {
        // Main has gone; there is no one to tell.
      });
  };
}
