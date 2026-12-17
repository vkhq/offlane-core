// SPDX-License-Identifier: GPL-3.0-or-later
// Written by scripts/catalog.ts from the folders in tools/; don’t change it
// by hand. Run `npm run catalog` after adding, moving or removing a tool.

import type { Launch } from '../../shared/launcher/launch';
import type { ToolHandler } from './queue';
import cleanUpAudioHandler from '../../tools/audio/clean-up-audio/handler';
import convertAudioHandler from '../../tools/audio/convert-audio/handler';
import extractAudioHandler from '../../tools/audio/extract-audio/handler';
import recordAudioHandler from '../../tools/audio/record-audio/handler';
import trimAudioHandler from '../../tools/audio/trim-audio/handler';
import convertDocumentHandler from '../../tools/documents/convert-document/handler';
import convertPdfHandler from '../../tools/documents/convert-pdf/handler';
import convertSpreadsheetHandler from '../../tools/documents/convert-spreadsheet/handler';
import convertToPdfHandler from '../../tools/documents/convert-to-pdf/handler';
import batchRenameHandler from '../../tools/files/batch-rename/handler';
import createArchiveHandler from '../../tools/files/create-archive/handler';
import extractArchiveHandler from '../../tools/files/extract-archive/handler';
import addBackdropHandler from '../../tools/images/add-backdrop/handler';
import compressImagesHandler from '../../tools/images/compress-images/handler';
import convertImagesHandler from '../../tools/images/convert-images/handler';
import markUpImageHandler from '../../tools/images/mark-up-image/handler';
import removeBackgroundHandler from '../../tools/images/remove-background/handler';
import removeMetadataHandler from '../../tools/images/remove-metadata/handler';
import resizeImagesHandler from '../../tools/images/resize-images/handler';
import rotateImagesHandler from '../../tools/images/rotate-images/handler';
import addPageNumbersHandler from '../../tools/pdf/add-page-numbers/handler';
import addPasswordHandler from '../../tools/pdf/add-password/handler';
import addWatermarkHandler from '../../tools/pdf/add-watermark/handler';
import compressPdfHandler from '../../tools/pdf/compress-pdf/handler';
import cropPdfHandler from '../../tools/pdf/crop-pdf/handler';
import deletePagesHandler from '../../tools/pdf/delete-pages/handler';
import extractPagesHandler from '../../tools/pdf/extract-pages/handler';
import imagesToPdfHandler from '../../tools/pdf/images-to-pdf/handler';
import mergePdfsHandler from '../../tools/pdf/merge-pdfs/handler';
import organizePdfHandler from '../../tools/pdf/organize-pdf/handler';
import pdfToImagesHandler from '../../tools/pdf/pdf-to-images/handler';
import redactPdfHandler from '../../tools/pdf/redact-pdf/handler';
import removePasswordHandler from '../../tools/pdf/remove-password/handler';
import removePdfMetadataHandler from '../../tools/pdf/remove-pdf-metadata/handler';
import signPdfHandler from '../../tools/pdf/sign-pdf/handler';
import splitPdfHandler from '../../tools/pdf/split-pdf/handler';
import extractTextHandler from '../../tools/text/extract-text/handler';
import summarizeHandler from '../../tools/text/summarize/handler';
import transcribeHandler from '../../tools/text/transcribe/handler';
import translateHandler from '../../tools/text/translate/handler';
import burnInSubtitlesHandler from '../../tools/video/burn-in-subtitles/handler';
import changeAspectRatioHandler from '../../tools/video/change-aspect-ratio/handler';
import changeSpeedHandler from '../../tools/video/change-speed/handler';
import compressVideoHandler from '../../tools/video/compress-video/handler';
import convertVideoHandler from '../../tools/video/convert-video/handler';
import cropVideoHandler from '../../tools/video/crop-video/handler';
import cutByWordsHandler from '../../tools/video/cut-by-words/handler';
import cutSilencesHandler from '../../tools/video/cut-silences/handler';
import easierToFollowHandler from '../../tools/video/easier-to-follow/handler';
import mergeVideosHandler from '../../tools/video/merge-videos/handler';
import muteVideoHandler from '../../tools/video/mute-video/handler';
import replaceAudioHandler from '../../tools/video/replace-audio/handler';
import resizeVideoHandler from '../../tools/video/resize-video/handler';
import rotateVideoHandler from '../../tools/video/rotate-video/handler';
import trimVideoHandler from '../../tools/video/trim-video/handler';
import videoToGifHandler from '../../tools/video/video-to-gif/handler';
import cleanUpAudioLaunch from '../../tools/audio/clean-up-audio/launch';
import convertAudioLaunch from '../../tools/audio/convert-audio/launch';
import extractAudioLaunch from '../../tools/audio/extract-audio/launch';
import recordAudioLaunch from '../../tools/audio/record-audio/launch';
import trimAudioLaunch from '../../tools/audio/trim-audio/launch';
import convertDocumentLaunch from '../../tools/documents/convert-document/launch';
import convertPdfLaunch from '../../tools/documents/convert-pdf/launch';
import convertSpreadsheetLaunch from '../../tools/documents/convert-spreadsheet/launch';
import convertToPdfLaunch from '../../tools/documents/convert-to-pdf/launch';
import batchRenameLaunch from '../../tools/files/batch-rename/launch';
import createArchiveLaunch from '../../tools/files/create-archive/launch';
import extractArchiveLaunch from '../../tools/files/extract-archive/launch';
import addBackdropLaunch from '../../tools/images/add-backdrop/launch';
import compressImagesLaunch from '../../tools/images/compress-images/launch';
import convertImagesLaunch from '../../tools/images/convert-images/launch';
import markUpImageLaunch from '../../tools/images/mark-up-image/launch';
import removeBackgroundLaunch from '../../tools/images/remove-background/launch';
import removeMetadataLaunch from '../../tools/images/remove-metadata/launch';
import resizeImagesLaunch from '../../tools/images/resize-images/launch';
import rotateImagesLaunch from '../../tools/images/rotate-images/launch';
import addPageNumbersLaunch from '../../tools/pdf/add-page-numbers/launch';
import addPasswordLaunch from '../../tools/pdf/add-password/launch';
import addWatermarkLaunch from '../../tools/pdf/add-watermark/launch';
import compressPdfLaunch from '../../tools/pdf/compress-pdf/launch';
import cropPdfLaunch from '../../tools/pdf/crop-pdf/launch';
import deletePagesLaunch from '../../tools/pdf/delete-pages/launch';
import extractPagesLaunch from '../../tools/pdf/extract-pages/launch';
import imagesToPdfLaunch from '../../tools/pdf/images-to-pdf/launch';
import mergePdfsLaunch from '../../tools/pdf/merge-pdfs/launch';
import organizePdfLaunch from '../../tools/pdf/organize-pdf/launch';
import pdfToImagesLaunch from '../../tools/pdf/pdf-to-images/launch';
import redactPdfLaunch from '../../tools/pdf/redact-pdf/launch';
import removePasswordLaunch from '../../tools/pdf/remove-password/launch';
import removePdfMetadataLaunch from '../../tools/pdf/remove-pdf-metadata/launch';
import signPdfLaunch from '../../tools/pdf/sign-pdf/launch';
import splitPdfLaunch from '../../tools/pdf/split-pdf/launch';
import extractTextLaunch from '../../tools/text/extract-text/launch';
import summarizeLaunch from '../../tools/text/summarize/launch';
import transcribeLaunch from '../../tools/text/transcribe/launch';
import translateLaunch from '../../tools/text/translate/launch';
import burnInSubtitlesLaunch from '../../tools/video/burn-in-subtitles/launch';
import changeAspectRatioLaunch from '../../tools/video/change-aspect-ratio/launch';
import changeSpeedLaunch from '../../tools/video/change-speed/launch';
import compressVideoLaunch from '../../tools/video/compress-video/launch';
import convertVideoLaunch from '../../tools/video/convert-video/launch';
import cropVideoLaunch from '../../tools/video/crop-video/launch';
import cutByWordsLaunch from '../../tools/video/cut-by-words/launch';
import cutSilencesLaunch from '../../tools/video/cut-silences/launch';
import easierToFollowLaunch from '../../tools/video/easier-to-follow/launch';
import mergeVideosLaunch from '../../tools/video/merge-videos/launch';
import muteVideoLaunch from '../../tools/video/mute-video/launch';
import replaceAudioLaunch from '../../tools/video/replace-audio/launch';
import resizeVideoLaunch from '../../tools/video/resize-video/launch';
import rotateVideoLaunch from '../../tools/video/rotate-video/launch';
import trimVideoLaunch from '../../tools/video/trim-video/launch';
import videoToGifLaunch from '../../tools/video/video-to-gif/launch';

/** Each tool that runs its own jobs, and its handler. */
export const handlers: readonly (readonly [string, ToolHandler])[] = [
  ['clean-up-audio', cleanUpAudioHandler],
  ['convert-audio', convertAudioHandler],
  ['extract-audio', extractAudioHandler],
  ['record-audio', recordAudioHandler],
  ['trim-audio', trimAudioHandler],
  ['convert-document', convertDocumentHandler],
  ['convert-pdf', convertPdfHandler],
  ['convert-spreadsheet', convertSpreadsheetHandler],
  ['convert-to-pdf', convertToPdfHandler],
  ['batch-rename', batchRenameHandler],
  ['create-archive', createArchiveHandler],
  ['extract-archive', extractArchiveHandler],
  ['add-backdrop', addBackdropHandler],
  ['compress-images', compressImagesHandler],
  ['convert-images', convertImagesHandler],
  ['mark-up-image', markUpImageHandler],
  ['remove-background', removeBackgroundHandler],
  ['remove-metadata', removeMetadataHandler],
  ['resize-images', resizeImagesHandler],
  ['rotate-images', rotateImagesHandler],
  ['add-page-numbers', addPageNumbersHandler],
  ['add-password', addPasswordHandler],
  ['add-watermark', addWatermarkHandler],
  ['compress-pdf', compressPdfHandler],
  ['crop-pdf', cropPdfHandler],
  ['delete-pages', deletePagesHandler],
  ['extract-pages', extractPagesHandler],
  ['images-to-pdf', imagesToPdfHandler],
  ['merge-pdfs', mergePdfsHandler],
  ['organize-pdf', organizePdfHandler],
  ['pdf-to-images', pdfToImagesHandler],
  ['redact-pdf', redactPdfHandler],
  ['remove-password', removePasswordHandler],
  ['remove-pdf-metadata', removePdfMetadataHandler],
  ['sign-pdf', signPdfHandler],
  ['split-pdf', splitPdfHandler],
  ['extract-text', extractTextHandler],
  ['summarize', summarizeHandler],
  ['transcribe', transcribeHandler],
  ['translate', translateHandler],
  ['burn-in-subtitles', burnInSubtitlesHandler],
  ['change-aspect-ratio', changeAspectRatioHandler],
  ['change-speed', changeSpeedHandler],
  ['compress-video', compressVideoHandler],
  ['convert-video', convertVideoHandler],
  ['crop-video', cropVideoHandler],
  ['cut-by-words', cutByWordsHandler],
  ['cut-silences', cutSilencesHandler],
  ['easier-to-follow', easierToFollowHandler],
  ['merge-videos', mergeVideosHandler],
  ['mute-video', muteVideoHandler],
  ['replace-audio', replaceAudioHandler],
  ['resize-video', resizeVideoHandler],
  ['rotate-video', rotateVideoHandler],
  ['trim-video', trimVideoHandler],
  ['video-to-gif', videoToGifHandler],
];

/** Each tool the launcher can run on files it holds, and how. */
export const launches: readonly (readonly [string, Launch])[] = [
  ['clean-up-audio', cleanUpAudioLaunch],
  ['convert-audio', convertAudioLaunch],
  ['extract-audio', extractAudioLaunch],
  ['record-audio', recordAudioLaunch],
  ['trim-audio', trimAudioLaunch],
  ['convert-document', convertDocumentLaunch],
  ['convert-pdf', convertPdfLaunch],
  ['convert-spreadsheet', convertSpreadsheetLaunch],
  ['convert-to-pdf', convertToPdfLaunch],
  ['batch-rename', batchRenameLaunch],
  ['create-archive', createArchiveLaunch],
  ['extract-archive', extractArchiveLaunch],
  ['add-backdrop', addBackdropLaunch],
  ['compress-images', compressImagesLaunch],
  ['convert-images', convertImagesLaunch],
  ['mark-up-image', markUpImageLaunch],
  ['remove-background', removeBackgroundLaunch],
  ['remove-metadata', removeMetadataLaunch],
  ['resize-images', resizeImagesLaunch],
  ['rotate-images', rotateImagesLaunch],
  ['add-page-numbers', addPageNumbersLaunch],
  ['add-password', addPasswordLaunch],
  ['add-watermark', addWatermarkLaunch],
  ['compress-pdf', compressPdfLaunch],
  ['crop-pdf', cropPdfLaunch],
  ['delete-pages', deletePagesLaunch],
  ['extract-pages', extractPagesLaunch],
  ['images-to-pdf', imagesToPdfLaunch],
  ['merge-pdfs', mergePdfsLaunch],
  ['organize-pdf', organizePdfLaunch],
  ['pdf-to-images', pdfToImagesLaunch],
  ['redact-pdf', redactPdfLaunch],
  ['remove-password', removePasswordLaunch],
  ['remove-pdf-metadata', removePdfMetadataLaunch],
  ['sign-pdf', signPdfLaunch],
  ['split-pdf', splitPdfLaunch],
  ['extract-text', extractTextLaunch],
  ['summarize', summarizeLaunch],
  ['transcribe', transcribeLaunch],
  ['translate', translateLaunch],
  ['burn-in-subtitles', burnInSubtitlesLaunch],
  ['change-aspect-ratio', changeAspectRatioLaunch],
  ['change-speed', changeSpeedLaunch],
  ['compress-video', compressVideoLaunch],
  ['convert-video', convertVideoLaunch],
  ['crop-video', cropVideoLaunch],
  ['cut-by-words', cutByWordsLaunch],
  ['cut-silences', cutSilencesLaunch],
  ['easier-to-follow', easierToFollowLaunch],
  ['merge-videos', mergeVideosLaunch],
  ['mute-video', muteVideoLaunch],
  ['replace-audio', replaceAudioLaunch],
  ['resize-video', resizeVideoLaunch],
  ['rotate-video', rotateVideoLaunch],
  ['trim-video', trimVideoLaunch],
  ['video-to-gif', videoToGifLaunch],
];
