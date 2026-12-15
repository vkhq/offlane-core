// What kind of file something is, by its extension: what a tool takes in, and
// what its outputs can be passed on to. No Electron, Node or React import.
import { RAW_EXTENSIONS } from './images/raw';

export type FileKind =
  | 'video'
  | 'audio'
  | 'image'
  | 'pdf'
  | 'document'
  | 'file';

/** Every kind there is, in the order they are offered: those with tools of
 *  their own first, and any other file last. */
export const FILE_KINDS: readonly FileKind[] = [
  'video',
  'audio',
  'image',
  'pdf',
  'document',
  'file',
];

const extensions: Record<Exclude<FileKind, 'file'>, string[]> = {
  video: [
    'mp4',
    'mov',
    'm4v',
    'mkv',
    'webm',
    'avi',
    'flv',
    'wmv',
    'mpg',
    'mpeg',
    'ts',
    '3gp',
  ],
  audio: [
    'mp3',
    'm4a',
    'aac',
    'wav',
    'flac',
    'ogg',
    'opus',
    'wma',
    'aiff',
    'aif',
  ],
  image: [
    'jpg',
    'jpeg',
    'png',
    'webp',
    'gif',
    'heic',
    'heif',
    'tif',
    'tiff',
    'bmp',
    'avif',
    // Camera RAW files are opened by the image tools too.
    ...RAW_EXTENSIONS,
  ],
  pdf: ['pdf'],
  // Writing, slides, sheets, books and notebooks: what the document tools
  // read or turn into another format. A PDF stays a kind of its own, as
  // its tools are apart.
  document: [
    'docx',
    'dotx',
    'doc',
    'odt',
    'rtf',
    'txt',
    'md',
    'markdown',
    'html',
    'htm',
    'epub',
    'mobi',
    'fb2',
    'xps',
    'oxps',
    'cbz',
    'cbt',
    'pptx',
    'ppt',
    'odp',
    'xlsx',
    'xlsm',
    'xls',
    'ods',
    'csv',
    'tsv',
    'ipynb',
    'rst',
    'org',
    'tex',
  ],
};

/** A file's kind from its name; anything unrecognised is just a file. */
export function fileKindOf(name: string): FileKind {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  for (const [kind, known] of Object.entries(extensions)) {
    if (known.includes(ext)) return kind as FileKind;
  }
  return 'file';
}
