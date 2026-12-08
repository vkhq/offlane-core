// SPDX-License-Identifier: GPL-3.0-or-later
import { defineTool } from '../../manifest';

// It takes only archives, which have no kind of their own among the kinds
// of file, so it names none: it isn't offered for every file there is.
export default defineTool({
  id: 'extract-archive',
  name: 'Extract Archive',
  description: 'Unpack a ZIP, 7z, RAR, tar, ISO or cpio archive beside it.',
  icon: 'FolderOpen',
  keywords: [
    'unzip',
    'unpack',
    'untar',
    'expand',
    'decompress',
    'open zip',
    'open rar',
    'open 7z',
    'iso',
    'tar.gz',
  ],
});
