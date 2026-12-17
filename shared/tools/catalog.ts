// SPDX-License-Identifier: GPL-3.0-or-later
// Written by scripts/catalog.ts from the folders in tools/; don’t change it
// by hand. Run `npm run catalog` after adding, moving or removing a tool.
//
// No Electron, Node or React here or in what it imports: the app’s pages
// read it, so a manifest and an options.ts stay as pure as shared/.

import type { ToolManifest } from '../../tools/manifest';
import type { Options } from '../tools';
import cleanUpAudioManifest from '../../tools/audio/clean-up-audio/manifest';
import { options as cleanUpAudioOptions } from '../../tools/audio/clean-up-audio/options';
import convertAudioManifest from '../../tools/audio/convert-audio/manifest';
import { options as convertAudioOptions } from '../../tools/audio/convert-audio/options';
import extractAudioManifest from '../../tools/audio/extract-audio/manifest';
import { options as extractAudioOptions } from '../../tools/audio/extract-audio/options';
import recordAudioManifest from '../../tools/audio/record-audio/manifest';
import { options as recordAudioOptions } from '../../tools/audio/record-audio/options';
import trimAudioManifest from '../../tools/audio/trim-audio/manifest';
import { options as trimAudioOptions } from '../../tools/audio/trim-audio/options';
import convertDocumentManifest from '../../tools/documents/convert-document/manifest';
import { options as convertDocumentOptions } from '../../tools/documents/convert-document/options';
import convertPdfManifest from '../../tools/documents/convert-pdf/manifest';
import { options as convertPdfOptions } from '../../tools/documents/convert-pdf/options';
import convertSpreadsheetManifest from '../../tools/documents/convert-spreadsheet/manifest';
import { options as convertSpreadsheetOptions } from '../../tools/documents/convert-spreadsheet/options';
import convertToPdfManifest from '../../tools/documents/convert-to-pdf/manifest';
import { options as convertToPdfOptions } from '../../tools/documents/convert-to-pdf/options';
import batchRenameManifest from '../../tools/files/batch-rename/manifest';
import { options as batchRenameOptions } from '../../tools/files/batch-rename/options';
import createArchiveManifest from '../../tools/files/create-archive/manifest';
import { options as createArchiveOptions } from '../../tools/files/create-archive/options';
import extractArchiveManifest from '../../tools/files/extract-archive/manifest';
import { options as extractArchiveOptions } from '../../tools/files/extract-archive/options';
import addBackdropManifest from '../../tools/images/add-backdrop/manifest';
import { options as addBackdropOptions } from '../../tools/images/add-backdrop/options';
import compressImagesManifest from '../../tools/images/compress-images/manifest';
import { options as compressImagesOptions } from '../../tools/images/compress-images/options';
import convertImagesManifest from '../../tools/images/convert-images/manifest';
import { options as convertImagesOptions } from '../../tools/images/convert-images/options';
import markUpImageManifest from '../../tools/images/mark-up-image/manifest';
import { options as markUpImageOptions } from '../../tools/images/mark-up-image/options';
import removeBackgroundManifest from '../../tools/images/remove-background/manifest';
import { options as removeBackgroundOptions } from '../../tools/images/remove-background/options';
import removeMetadataManifest from '../../tools/images/remove-metadata/manifest';
import { options as removeMetadataOptions } from '../../tools/images/remove-metadata/options';
import resizeImagesManifest from '../../tools/images/resize-images/manifest';
import { options as resizeImagesOptions } from '../../tools/images/resize-images/options';
import rotateImagesManifest from '../../tools/images/rotate-images/manifest';
import { options as rotateImagesOptions } from '../../tools/images/rotate-images/options';
import addPageNumbersManifest from '../../tools/pdf/add-page-numbers/manifest';
import { options as addPageNumbersOptions } from '../../tools/pdf/add-page-numbers/options';
import addPasswordManifest from '../../tools/pdf/add-password/manifest';
import { options as addPasswordOptions } from '../../tools/pdf/add-password/options';
import addWatermarkManifest from '../../tools/pdf/add-watermark/manifest';
import { options as addWatermarkOptions } from '../../tools/pdf/add-watermark/options';
import compressPdfManifest from '../../tools/pdf/compress-pdf/manifest';
import { options as compressPdfOptions } from '../../tools/pdf/compress-pdf/options';
import cropPdfManifest from '../../tools/pdf/crop-pdf/manifest';
import { options as cropPdfOptions } from '../../tools/pdf/crop-pdf/options';
import deletePagesManifest from '../../tools/pdf/delete-pages/manifest';
import { options as deletePagesOptions } from '../../tools/pdf/delete-pages/options';
import extractPagesManifest from '../../tools/pdf/extract-pages/manifest';
import { options as extractPagesOptions } from '../../tools/pdf/extract-pages/options';
import imagesToPdfManifest from '../../tools/pdf/images-to-pdf/manifest';
import { options as imagesToPdfOptions } from '../../tools/pdf/images-to-pdf/options';
import mergePdfsManifest from '../../tools/pdf/merge-pdfs/manifest';
import { options as mergePdfsOptions } from '../../tools/pdf/merge-pdfs/options';
import organizePdfManifest from '../../tools/pdf/organize-pdf/manifest';
import { options as organizePdfOptions } from '../../tools/pdf/organize-pdf/options';
import pdfToImagesManifest from '../../tools/pdf/pdf-to-images/manifest';
import { options as pdfToImagesOptions } from '../../tools/pdf/pdf-to-images/options';
import redactPdfManifest from '../../tools/pdf/redact-pdf/manifest';
import { options as redactPdfOptions } from '../../tools/pdf/redact-pdf/options';
import removePasswordManifest from '../../tools/pdf/remove-password/manifest';
import { options as removePasswordOptions } from '../../tools/pdf/remove-password/options';
import removePdfMetadataManifest from '../../tools/pdf/remove-pdf-metadata/manifest';
import { options as removePdfMetadataOptions } from '../../tools/pdf/remove-pdf-metadata/options';
import signPdfManifest from '../../tools/pdf/sign-pdf/manifest';
import { options as signPdfOptions } from '../../tools/pdf/sign-pdf/options';
import splitPdfManifest from '../../tools/pdf/split-pdf/manifest';
import { options as splitPdfOptions } from '../../tools/pdf/split-pdf/options';
import extractTextManifest from '../../tools/text/extract-text/manifest';
import { options as extractTextOptions } from '../../tools/text/extract-text/options';
import summarizeManifest from '../../tools/text/summarize/manifest';
import { options as summarizeOptions } from '../../tools/text/summarize/options';
import transcribeManifest from '../../tools/text/transcribe/manifest';
import { options as transcribeOptions } from '../../tools/text/transcribe/options';
import translateManifest from '../../tools/text/translate/manifest';
import { options as translateOptions } from '../../tools/text/translate/options';
import burnInSubtitlesManifest from '../../tools/video/burn-in-subtitles/manifest';
import { options as burnInSubtitlesOptions } from '../../tools/video/burn-in-subtitles/options';
import changeAspectRatioManifest from '../../tools/video/change-aspect-ratio/manifest';
import { options as changeAspectRatioOptions } from '../../tools/video/change-aspect-ratio/options';
import changeSpeedManifest from '../../tools/video/change-speed/manifest';
import { options as changeSpeedOptions } from '../../tools/video/change-speed/options';
import compressVideoManifest from '../../tools/video/compress-video/manifest';
import { options as compressVideoOptions } from '../../tools/video/compress-video/options';
import convertVideoManifest from '../../tools/video/convert-video/manifest';
import { options as convertVideoOptions } from '../../tools/video/convert-video/options';
import cropVideoManifest from '../../tools/video/crop-video/manifest';
import { options as cropVideoOptions } from '../../tools/video/crop-video/options';
import cutByWordsManifest from '../../tools/video/cut-by-words/manifest';
import { options as cutByWordsOptions } from '../../tools/video/cut-by-words/options';
import cutSilencesManifest from '../../tools/video/cut-silences/manifest';
import { options as cutSilencesOptions } from '../../tools/video/cut-silences/options';
import downloadVideoManifest from '../../tools/video/download-video/manifest';
import easierToFollowManifest from '../../tools/video/easier-to-follow/manifest';
import { options as easierToFollowOptions } from '../../tools/video/easier-to-follow/options';
import mergeVideosManifest from '../../tools/video/merge-videos/manifest';
import { options as mergeVideosOptions } from '../../tools/video/merge-videos/options';
import muteVideoManifest from '../../tools/video/mute-video/manifest';
import { options as muteVideoOptions } from '../../tools/video/mute-video/options';
import replaceAudioManifest from '../../tools/video/replace-audio/manifest';
import { options as replaceAudioOptions } from '../../tools/video/replace-audio/options';
import resizeVideoManifest from '../../tools/video/resize-video/manifest';
import { options as resizeVideoOptions } from '../../tools/video/resize-video/options';
import rotateVideoManifest from '../../tools/video/rotate-video/manifest';
import { options as rotateVideoOptions } from '../../tools/video/rotate-video/options';
import trimVideoManifest from '../../tools/video/trim-video/manifest';
import { options as trimVideoOptions } from '../../tools/video/trim-video/options';
import videoToGifManifest from '../../tools/video/video-to-gif/manifest';
import { options as videoToGifOptions } from '../../tools/video/video-to-gif/options';

/** One tool, as the sidebar, Home, quick search and its page know it. */
export type CatalogEntry = {
  /** The group it is listed under: the folder it sits in. */
  group: string;
  manifest: ToolManifest;
  /** What its page offers; none where the page builds them itself, as
   *  Download Video does from what a link offers. */
  options?: Options;
};

/** Every tool, by group and then by id. */
export const catalog: readonly CatalogEntry[] = [
  {
    group: 'audio',
    manifest: cleanUpAudioManifest,
    options: cleanUpAudioOptions,
  },
  {
    group: 'audio',
    manifest: convertAudioManifest,
    options: convertAudioOptions,
  },
  {
    group: 'audio',
    manifest: extractAudioManifest,
    options: extractAudioOptions,
  },
  {
    group: 'audio',
    manifest: recordAudioManifest,
    options: recordAudioOptions,
  },
  { group: 'audio', manifest: trimAudioManifest, options: trimAudioOptions },
  {
    group: 'documents',
    manifest: convertDocumentManifest,
    options: convertDocumentOptions,
  },
  {
    group: 'documents',
    manifest: convertPdfManifest,
    options: convertPdfOptions,
  },
  {
    group: 'documents',
    manifest: convertSpreadsheetManifest,
    options: convertSpreadsheetOptions,
  },
  {
    group: 'documents',
    manifest: convertToPdfManifest,
    options: convertToPdfOptions,
  },
  {
    group: 'files',
    manifest: batchRenameManifest,
    options: batchRenameOptions,
  },
  {
    group: 'files',
    manifest: createArchiveManifest,
    options: createArchiveOptions,
  },
  {
    group: 'files',
    manifest: extractArchiveManifest,
    options: extractArchiveOptions,
  },
  {
    group: 'images',
    manifest: addBackdropManifest,
    options: addBackdropOptions,
  },
  {
    group: 'images',
    manifest: compressImagesManifest,
    options: compressImagesOptions,
  },
  {
    group: 'images',
    manifest: convertImagesManifest,
    options: convertImagesOptions,
  },
  {
    group: 'images',
    manifest: markUpImageManifest,
    options: markUpImageOptions,
  },
  {
    group: 'images',
    manifest: removeBackgroundManifest,
    options: removeBackgroundOptions,
  },
  {
    group: 'images',
    manifest: removeMetadataManifest,
    options: removeMetadataOptions,
  },
  {
    group: 'images',
    manifest: resizeImagesManifest,
    options: resizeImagesOptions,
  },
  {
    group: 'images',
    manifest: rotateImagesManifest,
    options: rotateImagesOptions,
  },
  {
    group: 'pdf',
    manifest: addPageNumbersManifest,
    options: addPageNumbersOptions,
  },
  { group: 'pdf', manifest: addPasswordManifest, options: addPasswordOptions },
  {
    group: 'pdf',
    manifest: addWatermarkManifest,
    options: addWatermarkOptions,
  },
  { group: 'pdf', manifest: compressPdfManifest, options: compressPdfOptions },
  { group: 'pdf', manifest: cropPdfManifest, options: cropPdfOptions },
  { group: 'pdf', manifest: deletePagesManifest, options: deletePagesOptions },
  {
    group: 'pdf',
    manifest: extractPagesManifest,
    options: extractPagesOptions,
  },
  { group: 'pdf', manifest: imagesToPdfManifest, options: imagesToPdfOptions },
  { group: 'pdf', manifest: mergePdfsManifest, options: mergePdfsOptions },
  { group: 'pdf', manifest: organizePdfManifest, options: organizePdfOptions },
  { group: 'pdf', manifest: pdfToImagesManifest, options: pdfToImagesOptions },
  { group: 'pdf', manifest: redactPdfManifest, options: redactPdfOptions },
  {
    group: 'pdf',
    manifest: removePasswordManifest,
    options: removePasswordOptions,
  },
  {
    group: 'pdf',
    manifest: removePdfMetadataManifest,
    options: removePdfMetadataOptions,
  },
  { group: 'pdf', manifest: signPdfManifest, options: signPdfOptions },
  { group: 'pdf', manifest: splitPdfManifest, options: splitPdfOptions },
  { group: 'text', manifest: extractTextManifest, options: extractTextOptions },
  { group: 'text', manifest: summarizeManifest, options: summarizeOptions },
  { group: 'text', manifest: transcribeManifest, options: transcribeOptions },
  { group: 'text', manifest: translateManifest, options: translateOptions },
  {
    group: 'video',
    manifest: burnInSubtitlesManifest,
    options: burnInSubtitlesOptions,
  },
  {
    group: 'video',
    manifest: changeAspectRatioManifest,
    options: changeAspectRatioOptions,
  },
  {
    group: 'video',
    manifest: changeSpeedManifest,
    options: changeSpeedOptions,
  },
  {
    group: 'video',
    manifest: compressVideoManifest,
    options: compressVideoOptions,
  },
  {
    group: 'video',
    manifest: convertVideoManifest,
    options: convertVideoOptions,
  },
  { group: 'video', manifest: cropVideoManifest, options: cropVideoOptions },
  { group: 'video', manifest: cutByWordsManifest, options: cutByWordsOptions },
  {
    group: 'video',
    manifest: cutSilencesManifest,
    options: cutSilencesOptions,
  },
  { group: 'video', manifest: downloadVideoManifest },
  {
    group: 'video',
    manifest: easierToFollowManifest,
    options: easierToFollowOptions,
  },
  {
    group: 'video',
    manifest: mergeVideosManifest,
    options: mergeVideosOptions,
  },
  { group: 'video', manifest: muteVideoManifest, options: muteVideoOptions },
  {
    group: 'video',
    manifest: replaceAudioManifest,
    options: replaceAudioOptions,
  },
  {
    group: 'video',
    manifest: resizeVideoManifest,
    options: resizeVideoOptions,
  },
  {
    group: 'video',
    manifest: rotateVideoManifest,
    options: rotateVideoOptions,
  },
  { group: 'video', manifest: trimVideoManifest, options: trimVideoOptions },
  { group: 'video', manifest: videoToGifManifest, options: videoToGifOptions },
];
