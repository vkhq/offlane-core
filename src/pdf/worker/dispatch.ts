// Which work answers which job or ask. Every kind is listed here once, each
// with a file of its own, so work is added in its own file and this list
// never changes. TypeScript checks that no kind is left out.
//
// No Electron import.
import type { PdfJob } from '../../../shared/pdf/jobs';
import type { PdfJobResult, ReaderAsk } from '../messages';
import { answerClose } from './close';
import { runCompress } from './compress';
import { runCompressCompare, runCompressEstimate } from './compressLook';
import type { AskContext, JobContext } from './context';
import { runCrop } from './crop';
import { answerFields } from './fields';
import { answerInk } from './ink';
import { runFromBook } from './fromBook';
import { runFromPictures } from './fromPictures';
import { answerLinks } from './links';
import { runLock } from './lock';
import { answerMetadata, runRemoveMetadata } from './metadata';
import { answerOpen } from './open';
import { answerOutline } from './outline';
import { answerWeights } from './weights';
import { runPages } from './pages';
import { answerUnlock } from './password';
import { runPictures } from './pictures';
import { runPlace } from './place';
import { runRedact } from './redact';
import { runRenderForText } from './forText';
import { runSearchable } from './searchable';
import { answerPicture } from './render';
import { answerSearch } from './search';
import { runStamp } from './stamp';
import { runPageFromHtml, runPageFromMarkdown } from './toPage';
import { answerText } from './text';
import { runUnlock } from './unlock';

/** A kind nothing answers: only reached if a check above let one by. */
function unknownKind(kind: never): never {
  throw new Error(`Unknown kind: ${String(kind)}`);
}

/** Runs a checked job. */
export function runJob(
  job: PdfJob,
  context: JobContext,
): Promise<PdfJobResult> {
  switch (job.kind) {
    case 'pages':
      return runPages(job, context);
    case 'compress':
      return runCompress(job, context);
    case 'compress-estimate':
      return runCompressEstimate(job, context);
    case 'compress-compare':
      return runCompressCompare(job, context);
    case 'pictures':
      return runPictures(job, context);
    case 'from-pictures':
      return runFromPictures(job, context);
    case 'lock':
      return runLock(job, context);
    case 'unlock':
      return runUnlock(job, context);
    case 'place':
      return runPlace(job, context);
    case 'redact':
      return runRedact(job, context);
    case 'remove-metadata':
      return runRemoveMetadata(job, context);
    case 'stamp':
      return runStamp(job, context);
    case 'crop':
      return runCrop(job, context);
    case 'render-for-text':
      return runRenderForText(job, context);
    case 'searchable':
      return runSearchable(job, context);
    case 'from-book':
      return runFromBook(job, context);
    case 'page-from-markdown':
      return runPageFromMarkdown(job, context);
    case 'page-from-html':
      return runPageFromHtml(job, context);
    default:
      return unknownKind(job);
  }
}

/** Answers a checked ask. */
export function answerAsk(
  ask: ReaderAsk,
  context: AskContext,
): Promise<unknown> {
  switch (ask.do) {
    case 'open':
      return answerOpen(ask, context);
    case 'unlock':
      return answerUnlock(ask, context);
    case 'close':
      return answerClose(ask, context);
    case 'outline':
      return answerOutline(ask, context);
    case 'text':
      return answerText(ask, context);
    case 'search':
      return answerSearch(ask, context);
    case 'fields':
      return answerFields(ask, context);
    case 'picture':
      return answerPicture(ask, context);
    case 'links':
      return answerLinks(ask, context);
    case 'weights':
      return answerWeights(ask, context);
    case 'metadata':
      return answerMetadata(ask, context);
    case 'ink':
      return answerInk(ask, context);
    default:
      return unknownKind(ask);
  }
}
